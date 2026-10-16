import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { advance, created, errorOf, historyOf, initConvexTest, internalRun, timersOf } from "../test.setup";
import { DAY, GRACE_MS, PERIOD_MS, TRIAL_MS, subscription } from "./subscription";

// Scenario 2: a SaaS subscription. The trial, the dunning retries and pauses
// are timers on fake time; the provider's webhooks are the internal endpoint
// its httpAction would call, and its retries a stand-in action.

type ProviderEvent = (typeof internal.subscription.subscriptions.providerEvent)["_args"]["event"];
type CustomerEvent = (typeof api.subscription.subscriptions.change)["_args"]["event"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup(account = "acme") {
  const t = initConvexTest();
  const customer = t.withIdentity({ subject: account });
  const id = await created(customer.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" }));
  const row = () => t.run(async (ctx) => (await ctx.db.get("subscriptions", id))!);
  const state = async () => (await row()).state;
  const timers = () => timersOf(t, "subscription", id);
  const change = (event: CustomerEvent) => customer.mutation(api.subscription.subscriptions.change, { subscriptionId: id, event });
  const webhook = (eventId: string, event: ProviderEvent) =>
    t.mutation(internal.subscription.subscriptions.providerEvent, { subscriptionId: id, eventId, event });
  const adjustments = () =>
    t.run((ctx) =>
      ctx.db
        .query("billingAdjustments")
        .withIndex("by_subscription", (q) => q.eq("subscriptionId", id))
        .collect(),
    );
  return { t, customer, id, row, state, timers, change, webhook, adjustments };
}

// Past the trial, so the subscription is active.
async function activeSetup(account?: string) {
  const s = await setup(account);
  await advance(s.t, TRIAL_MS + 1_000, 60 * 60 * 1000);
  expect((await s.state()).kind).toBe("active");
  return s;
}

describe("the subscription's own timers", () => {
  test("a 14-day trial, a plan change in it, then active", async () => {
    const s = await setup();
    expect(await s.row()).toMatchObject({ plan: "basic", state: { kind: "trialing" } });
    const trial = await s.timers();
    expect(trial).toMatchObject([{ event: "TRIAL_OVER", dueAt: Date.now() + TRIAL_MS }]);

    // Staying put keeps the trial's timer: same job, same due time. The
    // plan is the row's, so the state doesn't change at all.
    await advance(s.t, 3 * DAY, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "pro" })).toMatchObject({ from: "trialing", to: "trialing" });
    expect(await s.row()).toMatchObject({ plan: "pro", state: { kind: "trialing" } });
    expect(await s.timers()).toEqual(trial);
    expect(await s.adjustments()).toEqual([]);

    await advance(s.t, 11 * DAY + 1_000, 60 * 60 * 1000);
    expect(await s.row()).toMatchObject({
      plan: "pro",
      state: { kind: "active", periodStart: expect.any(Number), periodEnd: expect.any(Number) },
    });
  });

  test("a downgrade halfway through the period is credited for the half left", async () => {
    const s = await activeSetup();
    await s.change({ type: "CHANGE_PLAN", plan: "pro" });
    await advance(s.t, PERIOD_MS / 2, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "basic" })).toMatchObject({ from: "active", to: "active" });
    expect(await s.row()).toMatchObject({ plan: "basic", state: { kind: "active" } });
    expect((await s.adjustments()).map((item) => [item.from, item.to, item.amount])).toEqual([
      ["basic", "pro", 20],
      ["pro", "basic", -10],
    ]);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "basic" })).toMatchObject({
      status: "rejected",
      reasons: ["It's on that plan already."],
    });
  });

  test("paused until a date, then active again; and resumed early", async () => {
    const s = await activeSetup();
    expect(await s.change({ type: "PAUSE", resumeAt: Date.now() - 1 })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["Pick a date to resume in the future."],
    });
    const resumeAt = Date.now() + 10 * DAY;
    await s.change({ type: "PAUSE", resumeAt });
    // The timer is at the date the customer picked: `at: "resumeAt"`.
    expect(await s.state()).toMatchObject({ kind: "paused", resumeAt });
    expect(await s.timers()).toMatchObject([{ event: "RESUME_DUE", dueAt: resumeAt }]);
    await advance(s.t, 10 * DAY - 60_000, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("paused");
    await advance(s.t, 120_000, 1_000);
    expect(await s.state()).toMatchObject({
      kind: "active",
      periodStart: expect.toSatisfy((at: number) => at >= resumeAt && at < resumeAt + 2_000),
    });

    await s.change({ type: "PAUSE", resumeAt: Date.now() + 20 * DAY });
    expect(await s.change({ type: "RESUME" })).toMatchObject({ from: "paused", to: "active" });
    await advance(s.t, 25 * DAY, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("active");
  });

  test("a send from any code, not just the endpoint, puts the timer at the state's date; another account is refused", async () => {
    const s = await activeSetup();
    const resumeAt = Date.now() + 5 * DAY;
    await s.customer.run((ctx) => subscription.send(ctx, s.id, { type: "PAUSE", resumeAt }));
    expect(await s.timers()).toMatchObject([{ event: "RESUME_DUE", dueAt: resumeAt }]);
    // The `customer` role, where v3's endpoint had a hand-written check.
    expect(
      await s.t.withIdentity({ subject: "intruder" }).mutation(api.subscription.subscriptions.change, {
        subscriptionId: s.id,
        event: { type: "CANCEL" },
      }),
    ).toEqual({ status: "rejected", code: "not_allowed", reasons: ["Only the subscribed account can do that."] });
  });
});

describe("the provider's webhooks", () => {
  test("a duplicate runs once, and its event ID can't be reused for another event", async () => {
    const s = await activeSetup();
    const failed = { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" } as const;
    expect(await s.webhook("evt_1", failed)).toMatchObject({ status: "done", to: "past_due" });
    expect(await s.webhook("evt_1", failed)).toEqual({ status: "duplicate" });
    const renewed = { type: "RENEWED", occurredAt: Date.now(), periodStart: 0, periodEnd: 1 } as const;
    expect(await errorOf(s.webhook("evt_1", renewed))).toMatchObject({ code: "EVENT_ID_REUSED" });
  });

  test("out of order: a failure older than a renewal already applied is refused", async () => {
    const s = await activeSetup();
    const now = Date.now();
    // The renewal happened after the failure (the card was updated), but
    // its webhook arrived first.
    await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS });
    expect((await s.row()).providerEventAt).toBe(now);
    expect(await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: now - 60_000, invoiceId: "in_1" })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["The provider sent a newer event, already applied, so this older one is ignored."],
    });
    expect(await s.state()).toMatchObject({ kind: "active", periodStart: now });
  });

  test("dunning: a retry on day 1 that succeeds ends it", async () => {
    const s = await activeSetup();
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    expect(await s.state()).toMatchObject({ kind: "past_due", retries: 0, nextRetryAt: failedAt + DAY });
    expect(await s.timers()).toMatchObject([{ event: "RETRY_DUE", dueAt: failedAt + DAY }]);
    await advance(s.t, DAY + 1_000, 60_000);
    // The provider's retry renewed it, with a new period from then.
    expect(await s.state()).toMatchObject({
      kind: "active",
      periodStart: expect.toSatisfy((at: number) => at >= failedAt + DAY && at < failedAt + DAY + 120_000),
    });
  });

  test("dunning: retries on days 1, 3 and 7, then 3 days' grace, then canceled as unpaid", async () => {
    const s = await activeSetup("broke_inc");
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    for (const [retries, day] of [
      [1, 3],
      [2, 7],
    ]) {
      await advance(s.t, failedAt + (day - 1) * DAY + 1_000 - Date.now(), 60_000);
      expect(await s.state(), `day ${day - 1}`).toMatchObject({ kind: "past_due", retries, nextRetryAt: failedAt + day * DAY });
    }
    await advance(s.t, failedAt + 7 * DAY + 1_000 - Date.now(), 60_000);
    expect(await s.state()).toMatchObject({ kind: "grace", invoiceId: "in_1" });
    await advance(s.t, GRACE_MS, 60_000);
    expect(await s.state()).toMatchObject({ kind: "canceled", reason: "unpaid" });
  });

  test("paying in the grace period makes it active again (the migration's RENEWED on grace)", async () => {
    const s = await activeSetup("broke_inc");
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    await advance(s.t, 7 * DAY + 1_000, 60_000);
    expect((await s.state()).kind).toBe("grace");
    // Without `RENEWED: paid` on grace, this compiles and is refused.
    const now = Date.now();
    expect(await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS })).toMatchObject({
      status: "done",
      from: "grace",
      to: "active",
    });
    await advance(s.t, GRACE_MS, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("active");
  });

  test("canceled is final: a late webhook is refused, not applied", async () => {
    const s = await activeSetup();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    expect(await s.change({ type: "CANCEL" })).toMatchObject({ from: "past_due", to: "canceled" });
    const now = Date.now();
    expect(await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS })).toMatchObject({
      status: "rejected",
      code: "not_accepted",
    });
    // Leaving past_due dropped the retry's timer.
    expect(await s.timers()).toEqual([]);
    await advance(s.t, 8 * DAY, 60 * 60 * 1000);
    expect(await s.state()).toMatchObject({ kind: "canceled", reason: "requested" });
  });
});

describe("what v4 checks, and what it doesn't", () => {
  test("renew both stays in active and enters it: a partial is refused, by the types and at runtime, naming the effect", async () => {
    const s = await activeSetup("broke_inc");
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    // v3's hole: this compiled, and failed on a validator message that named
    // nothing. v4's types refuse it (types.check.ts), so it needs a cast.
    vi.spyOn(subscription.implementation.effects, "renew").mockImplementation(
      async (_ctx, { event }) => ({ periodStart: event.periodStart, periodEnd: event.periodEnd }) as never,
    );
    const now = Date.now();
    expect(await errorOf(s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }))).toMatchObject({
      code: "WRONG_STATE",
      message: expect.stringContaining("subscription's renew effect returned undefined"),
    });
    expect((await s.state()).kind).toBe("past_due");
  });

  test("an effect that spreads the old state into another one: its timer's one delivery fails, and stays failed until rearmed", async () => {
    const s = await activeSetup();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    // v5 catches this statically (types.check.ts). Cast past it to prove that
    // deployed JavaScript still fails safely and exposes the failed timer.
    const spread = vi
      .spyOn(subscription.implementation.effects, "retryCharge")
      .mockImplementation(async (_ctx, { state }) => ({ ...state, kind: "charging" }) as never);
    await advance(s.t, DAY + 60_000, 1_000);
    expect((await s.state()).kind).toBe("past_due");
    expect(spread).toHaveBeenCalledTimes(1); // v3 retried it 5 times, then marked it stuck
    expect(await s.t.run((ctx) => subscription.inspect(ctx, s.id))).toMatchObject({ timers: [{ event: "RETRY_DUE", jobState: "failed" }] });
    expect(await s.t.query(internal.machines.overdueTimers, {})).toMatchObject([
      { machine: "subscription", id: s.id, event: "RETRY_DUE", jobState: "failed" },
    ]);
    // The fix ships; an operator rearms the timer, and it delivers.
    spread.mockRestore();
    await s.t.mutation(internal.machines.rearmTimer, { machine: "subscription", id: s.id, event: "RETRY_DUE" });
    await advance(s.t, 1_000, 100);
    expect((await s.state()).kind).not.toBe("past_due");
  });

  test("a row from before a deploy: its steps are recorded, and nothing says which rules made them", async () => {
    // As on v3: no version or manifest on a step, so the history can't be
    // read against the rules of its time.
    const t = initConvexTest();
    const id = await t.run((ctx) =>
      ctx.db.insert("subscriptions", {
        accountId: "old",
        plan: "basic",
        state: { kind: "active", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS },
        providerEventAt: 0,
      }),
    );
    await t.mutation(internal.subscription.subscriptions.providerEvent, {
      subscriptionId: id,
      eventId: "evt_1",
      event: { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" },
    });
    const [step] = await historyOf(t, "subscription", id);
    expect(step).toMatchObject({ event: "PAYMENT_FAILED", from: "active", to: "past_due", by: "server" });
    expect(Object.keys(step).filter((key) => /version|rev/i.test(key))).toEqual([]);
  });
});

test("a direct server send updates the watermark too, so an older endpoint webhook can't undo it", async () => {
  const s = await activeSetup();
  const now = Date.now();
  await internalRun(s.t, (ctx) =>
    subscription.send(ctx, s.id, {
      type: "RENEWED",
      occurredAt: now,
      periodStart: now,
      periodEnd: now + PERIOD_MS,
    }),
  );
  expect((await s.row()).providerEventAt).toBe(now);
  expect(await s.webhook("late", { type: "PAYMENT_FAILED", occurredAt: now - 1, invoiceId: "old" })).toMatchObject({
    status: "rejected",
    code: "guard_blocked",
  });
});

test("expectedState doesn't notice a plan change now that plan lives outside the state", async () => {
  const s = await activeSetup();
  const seen = await s.state();
  expect(await s.customer.run((ctx) => subscription.send(ctx, s.id, { type: "CHANGE_PLAN", plan: "pro" }, { expectedState: seen }))).toMatchObject({
    status: "done",
  });
  // The state didn't change, so the same old snapshot passes again. On v3
  // it included plan and this second change would have been stale.
  expect(await s.customer.run((ctx) => subscription.send(ctx, s.id, { type: "CHANGE_PLAN", plan: "basic" }, { expectedState: seen }))).toMatchObject({
    status: "done",
  });
  expect(await s.adjustments()).toHaveLength(2);
});

test("an unknown extra field through a spread still compiles but fails runtime validation", async () => {
  const s = await activeSetup();
  vi.spyOn(subscription.implementation.effects, "renew").mockImplementation(async (_ctx, { event }) => {
    const extra = { surprise: true };
    return { ...extra, kind: "active", periodStart: event.periodStart, periodEnd: event.periodEnd };
  });
  const now = Date.now();
  expect(await errorOf(s.webhook("unknown-field", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }))).toMatchObject(
    { code: "WRONG_STATE" },
  );
  expect(await s.t.run((ctx) => ctx.db.query("providerEvents").collect())).toEqual([]);
});
