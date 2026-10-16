import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import { approval } from "./approval/approval";
import { DAY, TRIAL_MS } from "./subscription/subscription";
import { advance, created, errorOf, initConvexTest } from "./test.setup";

// The runtime half of the write guard, on every scenario's tables. The types
// refuse these writes (each scenario's types.check.ts); writes.fixture.ts
// casts past the types, as plain JS or an `as any` would.

const write = makeFunctionReference<"mutation", { op: "insert" | "patch" | "delete"; table: string; id?: string; value: unknown }>(
  "writes.fixture:write",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("a machine's state can't be written outside it, in any scenario; app data can", async () => {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const mug = await t.run((ctx) => ctx.db.insert("products", { name: "Mug", price: 12, stock: 5 }));
  const order = await created(ana.mutation(api.order.orders.placeOrder, { lines: [{ productId: mug, quantity: 1 }] }));
  const subscription = await created(ana.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" }));
  const document = await created(ana.mutation(api.approval.approvals.createDocument, { title: "Q3 budget" }));
  const ticket = await created(ana.mutation(api.ticket.tickets.open, { subject: "Can't log in", priority: "normal" }));
  const job = await created(ana.mutation(api.job.jobs.enqueue, { prompt: "a cat" }));

  const refused: [string, string, Record<string, unknown>][] = [
    ["orders", order, { fulfillmentState: { kind: "cancelled", cancelledAt: 1 } }],
    ["orders", order, { paymentState: { kind: "voided", reason: "cancelled", voidedAt: 1 } }],
    ["subscriptions", subscription, { state: { kind: "canceled", canceledAt: 1, reason: "requested" } }],
    ["documents", document, { state: { kind: "approved", round: 1, approvedAt: 1 } }],
    ["tickets", ticket, { resolutionState: { kind: "paused", remainingMs: 60_000 } }],
    ["jobs", job, { state: { kind: "queued", attempt: 2 } }],
  ];
  for (const [table, id, value] of refused)
    expect(await errorOf(t.mutation(write, { op: "patch", table, id, value })), `${table}: ${Object.keys(value)}`).toMatchObject({
      code: "STATE_WRITE_OUTSIDE_MACHINE",
    });
  expect(await errorOf(t.mutation(write, { op: "delete", table: "orders", id: order, value: {} }))).toMatchObject({
    code: "STATE_WRITE_OUTSIDE_MACHINE",
  });
  expect(await errorOf(t.mutation(write, { op: "insert", table: "machineHistory", value: {} }))).toMatchObject({
    code: "STATE_WRITE_OUTSIDE_MACHINE",
  });
  const approval = { documentId: document, round: 1, approverId: "ana", state: { kind: "approved", decidedAt: 1 } };
  expect(await errorOf(t.mutation(write, { op: "insert", table: "approvals", value: approval }))).toMatchObject({
    code: "STATE_WRITE_OUTSIDE_MACHINE",
  });

  // The fields the rules depend on are app data, so these all go through.
  const allowed: [string, string, Record<string, unknown>][] = [
    ["orders", order, { total: 1 }],
    ["subscriptions", subscription, { providerEventAt: Date.now() + 86_400_000 }],
    ["tickets", ticket, { priority: "urgent" }],
    ["jobs", job, { prompt: "a dog" }],
  ];
  for (const [table, id, value] of allowed) expect(await errorOf(t.mutation(write, { op: "patch", table, id, value })), table).toBe("no error");
});

test("plan outside the union can skip proration through the guarded db", async () => {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const id = await created(ana.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" }));
  await advance(t, TRIAL_MS + 1_000, DAY);
  await t.mutation(write, { op: "patch", table: "subscriptions", id, value: { plan: "pro" } });
  expect(await t.run((ctx) => ctx.db.get("subscriptions", id))).toMatchObject({ plan: "pro", state: { kind: "active" } });
  expect(await t.run((ctx) => ctx.db.query("billingAdjustments").collect())).toEqual([]);
});

test("approverId outside the union can hand over a decision without REASSIGN or its notification", async () => {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const documentId = await created(ana.mutation(api.approval.approvals.createDocument, { title: "Budget" }));
  await ana.mutation(api.approval.approvals.submit, { documentId, approvers: ["ben"] });
  const row = await t.run((ctx) => ctx.db.query("approvals").unique());
  await t.mutation(write, { op: "patch", table: "approvals", id: row!._id, value: { approverId: "mallory" } });
  expect(await t.withIdentity({ subject: "ben" }).run((ctx) => approval.send(ctx, row!._id, { type: "APPROVE" }))).toMatchObject({
    status: "rejected",
    code: "not_allowed",
  });
  expect(await t.withIdentity({ subject: "mallory" }).run((ctx) => approval.send(ctx, row!._id, { type: "APPROVE" }))).toMatchObject({
    status: "done",
    to: "approved",
  });
  expect(await t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
});

test("every scenario's row inspection includes a birth event that send can never accept on that row", async () => {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const productId = await t.run((ctx) => ctx.db.insert("products", { name: "Mug", price: 12, stock: 5 }));
  const orderId = await created(ana.mutation(api.order.orders.placeOrder, { lines: [{ productId, quantity: 1 }] }));
  const subscriptionId = await created(ana.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" }));
  const documentId = await created(ana.mutation(api.approval.approvals.createDocument, { title: "Budget" }));
  const ticketId = await created(ana.mutation(api.ticket.tickets.open, { subject: "Billing", priority: "normal" }));
  const jobId = await created(ana.mutation(api.job.jobs.enqueue, { prompt: "a cat" }));
  const inspections = [
    ["PLACE", (await ana.query(api.order.orders.nextSteps, { orderId })).payment],
    ["SUBSCRIBE", await ana.query(api.subscription.subscriptions.nextSteps, { subscriptionId })],
    ["CREATE", await ana.query(api.approval.approvals.nextSteps, { documentId })],
    ["OPEN", (await ana.query(api.ticket.tickets.nextSteps, { ticketId })).lifecycle],
    ["ENQUEUE", await ana.query(api.job.jobs.nextSteps, { jobId })],
  ] as const;
  for (const [event, steps] of inspections)
    expect(
      steps!.events.find((step) => step.event === event),
      event,
    ).toMatchObject({ allowed: false, code: "not_accepted" });
});
