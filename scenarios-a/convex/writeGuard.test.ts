import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import { errorOf, initConvexTest } from "./test.setup";

// The runtime half of the write guard, on every scenario's tables. The types
// refuse these writes (each scenario's types.check.ts); writes.fixture.ts
// casts past the types, as plain JS or an `as any` would.

const write = makeFunctionReference<"mutation", { op: "insert" | "patch"; table: string; id?: string; value: unknown }>(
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
  const order = await ana.mutation(api.order.orders.placeOrder, { lines: [{ productId: mug, quantity: 1 }] });
  const subscription = await ana.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" });
  const document = await ana.mutation(api.approval.approvals.createDocument, { title: "Q3 budget" });
  const ticket = await ana.mutation(api.ticket.tickets.open, { subject: "Can't log in", priority: "normal" });
  const job = await ana.mutation(api.job.jobs.enqueue, { prompt: "a cat" });

  const refused: [string, string, Record<string, unknown>][] = [
    ["orders", order, { fulfillmentState: { kind: "cancelled", cancelledAt: 1 } }],
    ["orders", order, { paymentState: { kind: "voided", reason: "cancelled", voidedAt: 1 } }],
    ["subscriptions", subscription, { state: { kind: "canceled", plan: "basic", canceledAt: 1, reason: "requested" } }],
    ["documents", document, { state: { kind: "approved", round: 1, approvedAt: 1 } }],
    ["tickets", ticket, { resolutionState: { kind: "paused", remainingMs: 60_000 } }],
    ["jobs", job, { state: { kind: "queued", attempt: 2 } }],
  ];
  for (const [table, id, value] of refused)
    expect(await errorOf(t.mutation(write, { op: "patch", table, id, value })), `${table}: ${Object.keys(value)}`).toMatchObject({
      code: "STATE_WRITE_OUTSIDE_MACHINE",
    });
  const approval = { documentId: document, round: 1, state: { kind: "approved", approverId: "ana", decidedAt: 1 } };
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
  for (const [table, id, value] of allowed)
    expect(await errorOf(t.mutation(write, { op: "patch", table, id, value })), table).toBe("no error");
});
