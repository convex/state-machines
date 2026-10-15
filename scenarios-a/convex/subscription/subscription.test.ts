import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { publicCtx } from "../machines";
import { advance, errorOf, historyOf, initConvexTest, timersOf } from "../test.setup";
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
  const id = await customer.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" });
  const state = async () => (await t.run(async (ctx) => (await ctx.db.get("subscriptions", id))!)).state;
  const timers = () => timersOf(t, "subscription", id);
  const change = (event: CustomerEvent) =>
    customer.mutation(api.subscription.subscriptions.change, { subscriptionId: id, event });
  const webhook = (eventId: string, event: ProviderEvent) =>
    t.mutation(internal.subscription.subscriptions.providerEvent, { subscriptionId: id, eventId, event });
  const adjustments = () =>
    t.run((ctx) =>
      ctx.db
        .query("billingAdjustments")
        .withIndex("by_subscription", (q) => q.eq("subscriptionId", id))
        .collect(),
    );
  return { t, customer, id, state, timers, change, webhook, adjustments };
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
    expect(await s.state()).toEqual({ kind: "trialing", plan: "basic" });
    const trial = await s.timers();
    expect(trial).toMatchObject([{ event: "TRIAL_OVER", dueAt: Date.now() + TRIAL_MS }]);

    // Staying put keeps the trial's timer: same job, same due time.
    await advance(s.t, 3 * DAY, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "pro" })).toMatchObject({ from: "trialing", to: "trialing" });
    expect(await s.state()).toEqual({ kind: "trialing", plan: "pro" });
    expect(await s.timers()).toEqual(trial);
    expect(await s.adjustments()).toEqual([]);

    await advance(s.t, 11 * DAY + 1_000, 60 * 60 * 1000);
    expect(await s.state()).toEqual({
      kind: "active",
      plan: "pro",
      periodStart: expect.any(Number),
      periodEnd: expect.any(Number),
    });
  });

  test("a downgrade halfway through the period is credited for the half left", async () => {
    const s = await activeSetup();
    await s.change({ type: "CHANGE_PLAN", plan: "pro" });
    await advance(s.t, PERIOD_MS / 2, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "basic" })).toMatchObject({ from: "active", to: "active" });
    expect(await s.state()).toMatchObject({ kind: "active", plan: "basic" });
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

  test("a send from any code, not just the endpoint, puts the timer at the state's date", async () => {
    // v2's dated timers ran on a helper each endpoint had to call. Here the
    // due time is the machine's, so a bare send gets it right.
    const s = await activeSetup();
    const resumeAt = Date.now() + 5 * DAY;
    await s.customer.run((ctx) => subscription.send({ ...ctx, ...publicCtx(ctx) }, s.id, { type: "PAUSE", resumeAt }));
    expect(await s.timers()).toMatchObject([{ event: "RESUME_DUE", dueAt: resumeAt }]);
  });
});

describe("the provider's webhooks", () => {
  test("a duplicate runs once, and its event ID can't be reused for another event", async () => {
    const s = await activeSetup();
    const failed = { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" } as const;
    expect(await s.webhook("evt_1", failed)).toMatchObject({ status: "done", to: "past_due" });
    expect(await s.webhook("evt_1", failed)).toMatchObject({ status: "duplicate", to: "past_due" });
    const renewed = { type: "RENEWED", occurredAt: Date.now(), periodStart: 0, periodEnd: 1 } as const;
    expect(await errorOf(s.webhook("evt_1", renewed))).toMatchObject({ code: "REQUEST_ID_REUSED" });
  });

  test("out of order: a failure older than a renewal already applied is refused", async () => {
    const s = await activeSetup();
    const now = Date.now();
    // The renewal happened after the failure (the card was updated), but
    // its webhook arrived first.
    await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS });
    expect(
      await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: now - 60_000, invoiceId: "in_1" }),
    ).toMatchObject({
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

  test("paying in the grace period makes it active again (the migration's group membership)", async () => {
    const s = await activeSetup("broke_inc");
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    await advance(s.t, 7 * DAY + 1_000, 60_000);
    expect((await s.state()).kind).toBe("grace");
    // Without `grace` in the `owing` group, this compiles and is refused.
    const now = Date.now();
    expect(
      await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }),
    ).toMatchObject({ status: "done", from: "grace", to: "active" });
    await advance(s.t, GRACE_MS, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("active");
  });

  test("canceled is final: a late webhook is refused, not applied", async () => {
    const s = await activeSetup();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    expect(await s.change({ type: "CANCEL" })).toMatchObject({ from: "past_due", to: "canceled" });
    const now = Date.now();
    expect(
      await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }),
    ).toMatchObject({ status: "rejected", code: "not_accepted" });
    // Leaving past_due dropped the retry's timer.
    expect(await s.timers()).toEqual([]);
    await advance(s.t, 8 * DAY, 60 * 60 * 1000);
    expect(await s.state()).toMatchObject({ kind: "canceled", reason: "requested" });
  });
});

describe("what v3 doesn't check", () => {
  test("renew both stays in active and enters it, so its type takes a partial: one compiles, then fails at runtime", async () => {
    const s = await activeSetup("broke_inc");
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    // Right for active's own RENEWED (stays put), wrong for owing's (enters
    // active without `plan`). No cast: the effect's type allows it.
    vi.spyOn(subscription.implementation.effects, "renew").mockImplementation(async (_ctx, { event }) => ({
      periodStart: event.periodStart,
      periodEnd: event.periodEnd,
    }));
    const now = Date.now();
    const error = await errorOf(
      s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }),
    );
    // The schema refuses the write, in words that name neither the effect nor `plan`.
    expect(error).toEqual(expect.stringMatching(/^Validator error: Expected one of object, .*"kind":"active"/));
    expect((await s.state()).kind).toBe("past_due");
  });

  test("an effect that spreads the old state into another one: its timer retries 5 times, then is stuck", async () => {
    const s = await activeSetup();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    // Fine when staying put; entering charging it carries past_due's nextRetryAt.
    vi.spyOn(subscription.implementation.effects, "retryCharge").mockImplementation(async (_ctx, { state }) => ({ ...state }));
    await advance(s.t, DAY + 60_000, 1_000);
    expect((await s.state()).kind).toBe("past_due");
    const inspection = await s.t.run((ctx) => subscription.inspect(ctx, s.id));
    expect(inspection!.timers).toMatchObject([
      { event: "RETRY_DUE", attempt: 5, stuck: true, error: expect.stringMatching(/^Validator error/) },
    ]);
  });

  test("a row from before a deploy: its steps are recorded, and nothing says which rules made them", async () => {
    // v2 stamped each step with a version, whose manifest only create()
    // stored. v3 has neither, so the history can't be read against the
    // rules of the time.
    const t = initConvexTest();
    const id = await t.run((ctx) =>
      ctx.db.insert("subscriptions", {
        accountId: "old",
        state: { kind: "active", plan: "basic", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS },
        providerEventAt: 0,
      }),
    );
    await t.mutation(internal.subscription.subscriptions.providerEvent, {
      subscriptionId: id,
      eventId: "evt_1",
      event: { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" },
    });
    const [step] = await historyOf(t, "subscription", id);
    expect(step).toMatchObject({ seq: 1, event: "PAYMENT_FAILED", from: "active", to: "past_due", requestId: "evt_1" });
    expect(Object.keys(step).filter((key) => /version|rev/i.test(key))).toEqual([]);
  });
});
