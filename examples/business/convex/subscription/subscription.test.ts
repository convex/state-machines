import { codeOf } from "../test.code";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { advanceTime, created, errorOf, listHistoryOf, initConvexTest, internalRun, timersOf } from "../test.setup";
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
  await advanceTime(s.t, TRIAL_MS + 1_000, 60 * 60 * 1000);
  expect((await s.state()).kind).toBe("active");
  return s;
}

describe("the subscription's own timers", () => {
  test("a 14-day trial, a plan change in it, then active", async () => {
    const s = await setup();
    // The trial's end is part of its state: the library set it on entering.
    expect(await s.row()).toMatchObject({ plan: "basic", state: { kind: "trialing", trialEndsAt: Date.now() + TRIAL_MS } });
    const trial = await s.timers();
    expect(trial).toEqual([{ event: "TRIAL_OVER", dueAt: Date.now() + TRIAL_MS }]);

    // Staying put keeps the trial's deadline. The plan is the row's, so the
    // state doesn't change at all.
    await advanceTime(s.t, 3 * DAY, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "pro" })).toMatchObject({ from: "trialing", to: "trialing" });
    expect(await s.row()).toMatchObject({ plan: "pro", state: { kind: "trialing" } });
    expect(await s.timers()).toEqual(trial);
    expect(await s.adjustments()).toEqual([]);

    await advanceTime(s.t, 11 * DAY + 1_000, 60 * 60 * 1000);
    expect(await s.row()).toMatchObject({
      plan: "pro",
      state: { kind: "active", periodStart: expect.any(Number), periodEnd: expect.any(Number) },
    });
  });

  test("a downgrade halfway through the period is credited for the half left", async () => {
    const s = await activeSetup();
    await s.change({ type: "CHANGE_PLAN", plan: "pro" });
    await advanceTime(s.t, PERIOD_MS / 2, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "basic" })).toMatchObject({ from: "active", to: "active" });
    expect(await s.row()).toMatchObject({ plan: "basic", state: { kind: "active" } });
    expect((await s.adjustments()).map((item) => [item.from, item.to, item.amount])).toEqual([
      ["basic", "pro", 20],
      ["pro", "basic", -10],
    ]);
    expect(await errorOf(s.change({ type: "CHANGE_PLAN", plan: "basic" }))).toMatchObject({
      code: "GUARD_BLOCKED",
      reasons: ["It's on that plan already."],
    });
  });

  test("paused until a date, then active again; and resumed early", async () => {
    const s = await activeSetup();
    expect(await errorOf(s.change({ type: "PAUSE", resumeAt: Date.now() - 1 }))).toMatchObject({
      code: "GUARD_BLOCKED",
      reasons: ["Pick a date to resume in the future."],
    });
    const resumeAt = Date.now() + 10 * DAY;
    await s.change({ type: "PAUSE", resumeAt });
    // The timer is at the date the customer picked: `at: "resumeAt"`.
    expect(await s.state()).toMatchObject({ kind: "paused", resumeAt });
    expect(await s.timers()).toMatchObject([{ event: "RESUME_DUE", dueAt: resumeAt }]);
    await advanceTime(s.t, 10 * DAY - 60_000, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("paused");
    await advanceTime(s.t, 120_000, 1_000);
    expect(await s.state()).toMatchObject({
      kind: "active",
      periodStart: expect.toSatisfy((at: number) => at >= resumeAt && at < resumeAt + 2_000),
    });

    await s.change({ type: "PAUSE", resumeAt: Date.now() + 20 * DAY });
    expect(await s.change({ type: "RESUME" })).toMatchObject({ from: "paused", to: "active" });
    await advanceTime(s.t, 25 * DAY, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("active");
  });

  test("a send from any code, not just the endpoint, puts the timer at the state's date; another account is refused", async () => {
    const s = await activeSetup();
    const resumeAt = Date.now() + 5 * DAY;
    await s.customer.run((ctx) => subscription.send(ctx, s.id, { type: "PAUSE", resumeAt }));
    expect(await s.timers()).toMatchObject([{ event: "RESUME_DUE", dueAt: resumeAt }]);
    // The `customer` role refuses another account, with no check in the endpoint.
    expect(
      await errorOf(
        s.t.withIdentity({ subject: "intruder" }).mutation(api.subscription.subscriptions.change, {
          subscriptionId: s.id,
          event: { type: "CANCEL" },
        }),
      ),
    ).toMatchObject({ code: "NOT_ALLOWED", reasons: ["Only the subscribed account can do that."] });
  });
});

describe("the provider's webhooks", () => {
  test("a duplicate runs once, and its event ID can't be reused for another event", async () => {
    const s = await activeSetup();
    const failed = { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" } as const;
    expect(await s.webhook("evt_1", failed)).toMatchObject({ status: "done", to: "past_due" });
    expect(await s.webhook("evt_1", failed)).toEqual({ status: "duplicate" });
    const renewed = { type: "RENEWED", invoiceId: "in_1", occurredAt: Date.now(), periodStart: 0, periodEnd: 1 } as const;
    expect(await errorOf(s.webhook("evt_1", renewed))).toMatchObject({ code: "EVENT_ID_REUSED" });
  });

  test("out of order: a failure older than a renewal already applied is refused", async () => {
    const s = await activeSetup();
    const now = Date.now();
    // The renewal happened after the failure (the card was updated), but
    // its webhook arrived first.
    await s.webhook("evt_paid", { type: "RENEWED", invoiceId: "in_1", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS });
    expect((await s.row()).providerEventAt).toBe(now);
    expect(await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: now - 60_000, invoiceId: "in_1" })).toMatchObject({
      status: "rejected",
      code: "GUARD_BLOCKED",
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
    await advanceTime(s.t, DAY + 1_000, 60_000);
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
      await advanceTime(s.t, failedAt + (day - 1) * DAY + 1_000 - Date.now(), 60_000);
      expect(await s.state(), `day ${day - 1}`).toMatchObject({ kind: "past_due", retries, nextRetryAt: failedAt + day * DAY });
    }
    await advanceTime(s.t, failedAt + 7 * DAY + 1_000 - Date.now(), 60_000);
    expect(await s.state()).toMatchObject({ kind: "grace", invoiceId: "in_1" });
    await advanceTime(s.t, GRACE_MS, 60_000);
    expect(await s.state()).toMatchObject({ kind: "canceled", reason: "unpaid" });
  });

  test("paying in the grace period makes it active again", async () => {
    const s = await activeSetup("broke_inc");
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    await advanceTime(s.t, 7 * DAY + 1_000, 60_000);
    expect((await s.state()).kind).toBe("grace");
    // Without `RENEWED: paid` on grace, this compiles and is refused.
    const now = Date.now();
    expect(await s.webhook("evt_paid", { type: "RENEWED", invoiceId: "in_1", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS })).toMatchObject({
      status: "done",
      from: "grace",
      to: "active",
    });
    await advanceTime(s.t, GRACE_MS, 60 * 60 * 1000);
    expect((await s.state()).kind).toBe("active");
  });

  test("canceled is final: a late webhook is refused, not applied", async () => {
    const s = await activeSetup();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    expect(await s.change({ type: "CANCEL" })).toMatchObject({ from: "past_due", to: "canceled" });
    const now = Date.now();
    expect(await s.webhook("evt_paid", { type: "RENEWED", invoiceId: "in_1", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS })).toMatchObject({
      status: "rejected",
      code: "NOT_ACCEPTED",
    });
    // Leaving past_due dropped the retry's timer.
    expect(await s.timers()).toEqual([]);
    await advanceTime(s.t, 8 * DAY, 60 * 60 * 1000);
    expect(await s.state()).toMatchObject({ kind: "canceled", reason: "requested" });
  });
});

describe("what the types and the runtime catch, and what they don't", () => {
  test("renew both stays in active and enters it: a partial is refused, by the types and at runtime, naming the effect", async () => {
    const s = await activeSetup("broke_inc");
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" });
    // The types refuse this (types.check.ts), so it needs a cast. The runtime
    // error names the effect.
    vi.spyOn(codeOf(subscription).effects, "renew").mockImplementation(
      async (_ctx, { event }) => ({ periodStart: event.periodStart, periodEnd: event.periodEnd }) as never,
    );
    const now = Date.now();
    expect(await errorOf(s.webhook("evt_paid", { type: "RENEWED", invoiceId: "in_1", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }))).toMatchObject({
      code: "WRONG_STATE",
      message: expect.stringContaining("subscription's renew effect returned undefined"),
    });
    expect((await s.state()).kind).toBe("past_due");
  });

  test("an effect that spreads the old state into another one: its timer's step fails, and is recorded and retried until the fix ships", async () => {
    const s = await activeSetup();
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    // The types refuse this too (types.check.ts). Cast past them: deployed
    // JavaScript fails safely, and the failing timer shows.
    const spread = vi
      .spyOn(codeOf(subscription).effects, "retryCharge")
      .mockImplementation(async (_ctx, { state }) => ({ ...state, kind: "charging", opId: "one" }) as never);
    await advanceTime(s.t, DAY + 30_000, 1_000);
    expect((await s.state()).kind).toBe("past_due");
    expect(spread).toHaveBeenCalledTimes(1); // its retry is a minute after its deadline
    expect(await s.customer.run((ctx) => subscription.inspect(ctx, s.id))).toMatchObject({ timers: [{ event: "RETRY_DUE", dueAt: failedAt + DAY }] });
    expect(await s.t.query(internal.machines.listFailingTimers, {})).toEqual([
      {
        machine: "subscription",
        subject: s.id,
        state: "past_due",
        event: "RETRY_DUE",
        dueAt: failedAt + DAY,
        error: "subscription's retryCharge effect returned a charging the schema refuses.",
        attempts: 1,
        retryAt: failedAt + DAY + 60_000,
      },
    ]);
    // The fix ships; an operator retries the timer, and it delivers.
    spread.mockRestore();
    expect(await s.t.mutation(internal.machines.retryFailingTimers, { machine: "subscription", event: "RETRY_DUE" })).toBe(1);
    await advanceTime(s.t, 1_000, 100);
    expect((await s.state()).kind).not.toBe("past_due");
    expect(await s.t.query(internal.machines.listFailingTimers, {})).toEqual([]);
  });

  test("a row from before a deploy: its steps are recorded, and nothing says which rules made them", async () => {
    // A step holds no version or manifest, so history can't be read against
    // the rules of its time. Keep deployed manifests elsewhere if audits need it.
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
    const [step] = await listHistoryOf(t, "subscription", id);
    expect(step).toMatchObject({ event: "PAYMENT_FAILED", from: "active", to: "past_due", by: "server" });
    expect(Object.keys(step).filter((key) => /version|rev/i.test(key))).toEqual([]);
  });
});

test("a direct server send updates the watermark too, so an older endpoint webhook can't undo it", async () => {
  const s = await activeSetup();
  const now = Date.now();
  await internalRun(s.t, (ctx) =>
    subscription.send(ctx, s.id, {
      type: "RENEWED", invoiceId: "in_1",
      occurredAt: now,
      periodStart: now,
      periodEnd: now + PERIOD_MS,
    }),
  );
  expect((await s.row()).providerEventAt).toBe(now);
  expect(await s.webhook("late", { type: "PAYMENT_FAILED", occurredAt: now - 1, invoiceId: "old" })).toMatchObject({
    status: "rejected",
    code: "GUARD_BLOCKED",
  });
});

test("two plan changes in a row both apply: send has no precondition on the state", async () => {
  const s = await activeSetup();
  expect(await s.customer.run((ctx) => subscription.send(ctx, s.id, { type: "CHANGE_PLAN", plan: "pro" }))).toMatchObject({
    from: "active",
    to: "active",
  });
  // Both intentions apply to the current row. To refuse a stale one, put a
  // revision in the event and check it in a guard.
  expect(await s.customer.run((ctx) => subscription.send(ctx, s.id, { type: "CHANGE_PLAN", plan: "basic" }))).toMatchObject({
    from: "active",
    to: "active",
  });
  expect(await s.adjustments()).toHaveLength(2);
});

test("a cancellation from a page loaded before a renewal still applies after it", async () => {
  const s = await activeSetup();
  const seen = await s.state();
  if (seen.kind !== "active") throw new Error("Not active");
  const periodEnd = seen.periodEnd + PERIOD_MS;
  await s.webhook("renew-before-cancel", { type: "RENEWED", invoiceId: "in_1", occurredAt: Date.now(), periodStart: seen.periodEnd, periodEnd });
  expect(await s.row()).toMatchObject({ state: { kind: "active", periodEnd } });
  // The customer saw another period, but the same kind of state, and nothing
  // checks what they saw.
  expect(await s.change({ type: "CANCEL" })).toMatchObject({ to: "canceled" });
  expect(seen.periodEnd).not.toBe(periodEnd);
});

test("an unknown extra field through a spread compiles, but fails runtime validation", async () => {
  const s = await activeSetup();
  vi.spyOn(codeOf(subscription).effects, "renew").mockImplementation(async (_ctx, { event }) => {
    const extra = { surprise: true };
    return { ...extra, kind: "active", periodStart: event.periodStart, periodEnd: event.periodEnd };
  });
  const now = Date.now();
  expect(await errorOf(s.webhook("unknown-field", { type: "RENEWED", invoiceId: "in_1", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }))).toMatchObject(
    { code: "WRONG_STATE" },
  );
  expect(await s.t.run((ctx) => ctx.db.query("providerEvents").collect())).toEqual([]);
});

test("a thrown renewal callback recovers the original period without charging again", async () => {
  const s = await activeSetup();
  const start = Date.now() + DAY;
  await s.webhook("failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "one" });
  vi.spyOn(codeOf(subscription).effects, "renew").mockRejectedValueOnce(new Error("callback failed"));
  await advanceTime(s.t, DAY, 60_000);
  expect((await s.state()).kind).toBe("charging");
  await advanceTime(s.t, 5 * 60_000, 1_000);
  expect(await s.state()).toEqual({ kind: "active", paidInvoiceId: "one", periodStart: start, periodEnd: start + PERIOD_MS });
});

test("a late callback from an earlier attempt cannot settle the next retry", async () => {
  const s = await activeSetup("slow");
  const failedAt = Date.now();
  await s.webhook("failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "one" });
  await advanceTime(s.t, DAY + 6 * 60_000, 60_000);
  const first = await s.state();
  if (first.kind !== "charge_review") throw new Error("Expected a missing receipt to need review");
  expect(await s.webhook("wrong", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "other", opId: first.opId })).toMatchObject({ code: "GUARD_BLOCKED" });
  await s.webhook("declined", { type: "PAYMENT_FAILED", opId: first.opId, occurredAt: Date.now(), invoiceId: "one" });
  await advanceTime(s.t, failedAt + 3 * DAY - Date.now(), 60_000);
  const second = await s.state();
  expect(second).toMatchObject({ kind: "charging", retries: 1, opId: expect.not.stringMatching(first.opId) });
  await s.t.run(ctx => ctx.db.insert("providerReceipts", { opId: first.opId, occurredAt: Date.now(), outcome: "paid" }));
  await s.t.mutation(internal.subscription.provider.finishInvoice, { subscriptionId: s.id, opId: first.opId });
  expect(await s.webhook("old-attempt", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "one", opId: first.opId })).toMatchObject({ code: "GUARD_BLOCKED" });
  expect(await s.state()).toEqual(second);
  await s.change({ type: "CANCEL" });
  await advanceTime(s.t, 6 * 60_000);
  expect(await s.state()).toMatchObject({ kind: "canceled", reason: "requested" });
});

test("reconciled declines keep the original retry dates and end in grace", async () => {
  const s = await activeSetup("broke");
  const failedAt = Date.now();
  await s.webhook("failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "one" });
  for (const [i, day] of [1, 3, 7].entries()) {
    const dueAt = failedAt + day * DAY;
    vi.spyOn(codeOf(subscription).effects, i === 2 ? "startGrace" : "nextRetry").mockRejectedValueOnce(new Error("callback failed"));
    await advanceTime(s.t, dueAt - Date.now(), 60_000);
    expect(await s.state()).toMatchObject({ kind: "charging", retries: i });
    await advanceTime(s.t, 5 * 60_000, 60_000);
    expect((await s.row()).providerEventAt).toBe(dueAt);
    expect((await s.state()).kind).toBe(i === 2 ? "grace" : "past_due");
  }
});

test("cancel keeps a paid attempt available for review without reopening access", async () => {
  const s = await activeSetup();
  await s.webhook("failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "one" });
  vi.spyOn(codeOf(subscription).effects, "renew").mockRejectedValueOnce(new Error("callback failed"));
  await advanceTime(s.t, DAY, 60_000);
  const state = await s.state();
  if (state.kind !== "charging") throw new Error("Expected an outstanding payment");
  await s.change({ type: "CANCEL" });
  await s.t.mutation(internal.subscription.provider.finishInvoice, { subscriptionId: s.id, opId: state.opId });
  expect(await s.state()).toMatchObject({ kind: "canceled", reviewOpId: state.opId });
  expect(await s.t.run(ctx => ctx.db.query("providerReceipts").collect())).toMatchObject([{ opId: state.opId, outcome: "paid" }]);
});

test("an invoice paid separately wins over a same-time decline", async () => {
  const s = await activeSetup("slow");
  await s.webhook("failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "one" });
  await advanceTime(s.t, DAY, 60_000);
  const now = Date.now();
  const paid = { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS } as const;
  expect(await s.webhook("other", { ...paid, invoiceId: "other" })).toMatchObject({ code: "GUARD_BLOCKED" });
  expect(await s.webhook("paid", { ...paid, invoiceId: "one" })).toMatchObject({ to: "active" });
  expect(await s.webhook("tie", { type: "PAYMENT_FAILED", occurredAt: now, invoiceId: "one" })).toMatchObject({ code: "GUARD_BLOCKED" });
  expect(await s.timers()).toEqual([]);
});

test("a delayed worker restarts the receipt check without a second charge", async () => {
  const s = await activeSetup();
  await s.webhook("failed", { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "one" });
  const enqueue = vi.spyOn(codeOf(subscription).jobs, "retryInvoice").mockResolvedValueOnce(undefined);
  await advanceTime(s.t, DAY + 6 * 60_000, 60_000);
  const state = await s.state();
  if (state.kind !== "charge_review") throw new Error("Expected review before the worker started");
  await s.t.mutation(internal.subscription.provider.processInvoice, { subscriptionId: s.id, opId: state.opId });
  await advanceTime(s.t, 5 * 60_000, 60_000);
  expect(await s.state()).toMatchObject({ kind: "active", paidInvoiceId: "one" });
  expect(enqueue).toHaveBeenCalledTimes(1);
});
