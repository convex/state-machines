import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, errorOf, initConvexTest } from "../test.setup";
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
  const billing = async () => (await t.run(async (ctx) => (await ctx.db.get("subscriptions", id))!)).billing;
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
  return { t, customer, id, billing, change, webhook, adjustments };
}

// Past the trial, so the subscription is active.
async function activeSetup(account?: string) {
  const s = await setup(account);
  await advance(s.t, TRIAL_MS + 1_000, 60 * 60 * 1000);
  expect((await s.billing()).status).toBe("active");
  return s;
}

describe("the subscription's own timers", () => {
  test("a 14-day trial, a plan change in it, then active", async () => {
    const s = await setup();
    const trial = await s.billing();
    expect(trial).toMatchObject({ status: "trialing", plan: "basic", timer: { dueAt: Date.now() + TRIAL_MS } });

    // Staying put keeps the trial's timer: same job, same due time.
    await advance(s.t, 3 * DAY, 60 * 60 * 1000);
    expect(await s.change({ type: "CHANGE_PLAN", plan: "pro" })).toMatchObject({ from: "trialing", to: "trialing" });
    expect(await s.billing()).toEqual({ ...trial, plan: "pro" });
    expect(await s.adjustments()).toEqual([]);

    await advance(s.t, 11 * DAY + 1_000, 60 * 60 * 1000);
    expect(await s.billing()).toEqual({
      status: "active",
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
    const billing = await s.billing();
    expect(billing).toMatchObject({ status: "active", plan: "basic" });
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
    // The timer is at the date the customer picked, not the library's fixed `after.ms`.
    expect(await s.billing()).toMatchObject({ status: "paused", resumeAt, timer: { dueAt: resumeAt } });
    await advance(s.t, 10 * DAY - 60_000, 60 * 60 * 1000);
    expect((await s.billing()).status).toBe("paused");
    await advance(s.t, 120_000, 1_000);
    expect(await s.billing()).toMatchObject({
      status: "active",
      periodStart: expect.toSatisfy((at: number) => at >= resumeAt && at < resumeAt + 2_000),
    });

    await s.change({ type: "PAUSE", resumeAt: Date.now() + 20 * DAY });
    expect(await s.change({ type: "RESUME" })).toMatchObject({ from: "paused", to: "active" });
    await advance(s.t, 25 * DAY, 60 * 60 * 1000);
    expect((await s.billing()).status).toBe("active");
  });
});

describe("the provider's webhooks", () => {
  test("a duplicate runs once, and its event ID can't be reused for another event", async () => {
    const s = await activeSetup();
    const failed = { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" } as const;
    expect(await s.webhook("evt_1", failed)).toMatchObject({ status: "transitioned", to: "past_due" });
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
    expect(await s.billing()).toMatchObject({ status: "active", periodStart: now });
  });

  test("dunning: a retry on day 1 that succeeds ends it", async () => {
    const s = await activeSetup();
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    expect(await s.billing()).toMatchObject({
      status: "past_due",
      retries: 0,
      nextRetryAt: failedAt + DAY,
      timer: { dueAt: failedAt + DAY },
    });
    await advance(s.t, DAY + 1_000, 60_000);
    // The provider's retry renewed it, with a new period from then.
    expect(await s.billing()).toMatchObject({
      status: "active",
      periodStart: expect.toSatisfy((at: number) => at >= failedAt + DAY && at < failedAt + DAY + 120_000),
    });
  });

  test("dunning: retries on days 1, 3 and 7, then 3 days' grace, then canceled as unpaid", async () => {
    const s = await activeSetup("broke_inc");
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    for (const [retries, day] of [[1, 3], [2, 7]]) {
      await advance(s.t, failedAt + (day - 1) * DAY + 1_000 - Date.now(), 60_000);
      expect(await s.billing(), `day ${day - 1}`).toMatchObject({ status: "past_due", retries, nextRetryAt: failedAt + day * DAY });
    }
    await advance(s.t, failedAt + 7 * DAY + 1_000 - Date.now(), 60_000);
    expect(await s.billing()).toMatchObject({ status: "grace", invoiceId: "in_1" });
    await advance(s.t, GRACE_MS, 60_000);
    expect(await s.billing()).toMatchObject({ status: "canceled", reason: "unpaid" });
  });

  test("paying in the grace period makes it active again (the migration's group membership)", async () => {
    const s = await activeSetup("broke_inc");
    const failedAt = Date.now();
    await s.webhook("evt_failed", { type: "PAYMENT_FAILED", occurredAt: failedAt, invoiceId: "in_1" });
    await advance(s.t, 7 * DAY + 1_000, 60_000);
    expect((await s.billing()).status).toBe("grace");
    // Without `grace` in the `owing` group, this compiles and is refused.
    const now = Date.now();
    expect(
      await s.webhook("evt_paid", { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS }),
    ).toMatchObject({ status: "transitioned", from: "grace", to: "active" });
    await advance(s.t, GRACE_MS, 60 * 60 * 1000);
    expect((await s.billing()).status).toBe("active");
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
    await advance(s.t, 8 * DAY, 60 * 60 * 1000);
    expect(await s.billing()).toMatchObject({ status: "canceled", reason: "requested" });
  });
});

describe("after a deploy that changes the machine", () => {
  test("a row from before it: its steps name a version whose manifest was never stored", async () => {
    const t = initConvexTest();
    // As an earlier deploy left it. This version of the machine hasn't
    // created a row yet, and only create() stores a version's manifest.
    const id = await t.run((ctx) =>
      ctx.db.insert("subscriptions", {
        accountId: "old",
        billing: { status: "active", plan: "basic", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS },
        billingRev: 7,
        providerEventAt: 0,
      }),
    );
    await t.mutation(internal.subscription.subscriptions.providerEvent, {
      subscriptionId: id,
      eventId: "evt_1",
      event: { type: "PAYMENT_FAILED", occurredAt: Date.now(), invoiceId: "in_1" },
    });
    const { page } = await t.query(components.machineHistory.lib.history, {
      machine: "subscription",
      subject: id,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page).toMatchObject([{ rev: 8, from: "active", to: "past_due", version: subscription.version }]);
    expect(
      await t.query(components.machineHistory.lib.manifest, { machine: "subscription", version: subscription.version }),
    ).toBeNull();
  });
});
