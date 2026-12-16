import { codeOf } from "../test.code";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advanceTime, created, errorOf, listHistoryOf, initConvexTest, internalRun, timersOf, listWorkerJobs } from "../test.setup";
import { fulfillment } from "./fulfillment";
import { payment, WINDOW_MS } from "./payment";

// Scenario 1: an order with two machines on one row, a free cancellation
// window, and stock shared by every order. On convex-test, with the real
// scheduler (fake time), the provider's actions and the history component.

type PaymentEvent = (typeof internal.order.orders.providerEvent)["_args"]["event"];
type FulfillEvent = (typeof api.order.orders.fulfill)["_args"]["event"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup() {
  const t = initConvexTest();
  const mug = await t.run((ctx) => ctx.db.insert("products", { name: "Mug", price: 12, stock: 5 }));
  const tee = await t.run((ctx) => ctx.db.insert("products", { name: "T-shirt", price: 20, stock: 1 }));
  const ana = t.withIdentity({ subject: "ana" });
  const ben = t.withIdentity({ subject: "ben" });
  const warehouse = t.withIdentity({ subject: "wes", roles: ["warehouse"] });
  const place = (who: typeof ana, productId: Id<"products">, quantity: number) =>
    created(who.mutation(api.order.orders.placeOrder, { lines: [{ productId, quantity }] }));
  const order = (id: Id<"orders">) => t.run(async (ctx) => (await ctx.db.get("orders", id))!);
  const stock = (id: Id<"products">) => t.run(async (ctx) => (await ctx.db.get("products", id))!.stock);
  const provider = (orderId: Id<"orders">, eventId: string, event: PaymentEvent) =>
    t.mutation(internal.order.orders.providerEvent, { orderId, eventId, event });
  const authorise = (orderId: Id<"orders">, authorisationId = "auth_1") =>
    provider(orderId, `evt_auth_${orderId}`, { type: "AUTHORISED", authorisationId });
  const fulfill = (orderId: Id<"orders">, event: FulfillEvent) => warehouse.mutation(api.order.orders.fulfill, { orderId, event });
  const ship = { type: "SHIP", carrier: "DPD", trackingNumber: "DPD123" } as const;
  return { t, mug, tee, ana, ben, warehouse, place, order, stock, provider, authorise, fulfill, ship };
}

describe("the order's two machines", () => {
  test("placed, authorised, captured when the window closes, then packed, shipped and delivered", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    // PLACE started both machines, and the payment's start took the stock.
    expect(await t.stock(t.mug)).toBe(3);
    expect(await t.order(id)).toMatchObject({
      total: 24,
      paymentState: { kind: "awaiting" },
      fulfillmentState: { kind: "unfulfilled" },
    });
    // The unpaid timer's deadline is part of the awaiting state: the library set it on entering.
    expect((await t.order(id)).paymentState).toEqual({ kind: "awaiting", payBy: Date.now() + WINDOW_MS });
    expect(await timersOf(t.t, "payment", id)).toEqual([{ event: "NEVER_PAID", dueAt: Date.now() + WINDOW_MS }]);

    await t.authorise(id);
    expect((await t.order(id)).paymentState).toEqual({ kind: "authorised", authorisationId: "auth_1", windowClosesAt: Date.now() + WINDOW_MS });
    // Packing waits for the window: the guard reads the payment's field.
    expect(await errorOf(t.fulfill(id, { type: "PACK" }))).toMatchObject({
      code: "GUARD_BLOCKED",
      reasons: [expect.stringContaining("can still cancel for free")],
    });

    // The window's timer asks the provider to capture; its answer comes back as an event.
    await advanceTime(t.t, WINDOW_MS + 1_000);
    expect((await t.order(id)).paymentState).toEqual({
      kind: "captured",
      chargeId: "ch_auth_1",
      capturedAt: expect.any(Number),
    });

    for (const [event, to] of [
      [{ type: "PACK" }, "packed"],
      [t.ship, "shipped"],
      [{ type: "DELIVERED" }, "delivered"],
    ] as const)
      expect((await t.fulfill(id, event)).to, event.type).toBe(to);
    expect((await t.order(id)).fulfillmentState).toEqual({
      kind: "delivered",
      trackingNumber: "DPD123",
      deliveredAt: expect.any(Number),
    });
    expect(await t.stock(t.mug)).toBe(3);
  });

  test("shipping needs captured payment; inspect needs tracking input before checking the guard", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id, "slow_1"); // the provider won't answer the capture by itself
    await advanceTime(t.t, WINDOW_MS + 1_000);
    expect((await t.order(id)).paymentState.kind).toBe("capturing");
    expect((await t.fulfill(id, { type: "PACK" })).to).toBe("packed");

    expect(await errorOf(t.fulfill(id, t.ship))).toMatchObject({
      code: "GUARD_BLOCKED",
      reasons: ["The payment hasn't been captured, so it can't ship yet."],
    });
    // SHIP needs a payload to execute, but this guard only reads the row.
    // inspect asks for any required input before it evaluates a guard, even
    // one that only reads the row.
    const steps = await t.warehouse.query(api.order.orders.nextSteps, { orderId: id });
    expect(steps.fulfillment!.events.find((step) => step.event === "SHIP")).toMatchObject({
      allowed: "needs_input",
      to: null,
      reasons: [],
    });
    const tried = await t.warehouse.run((ctx) => fulfillment.inspect(ctx, id, [t.ship]));
    expect(tried!.events.find((step) => step.event === "SHIP")).toMatchObject({
      allowed: false,
      code: "GUARD_BLOCKED",
      reasons: ["The payment hasn't been captured, so it can't ship yet."],
    });
    // inspect lists only the caller's roles' events: the customer sees none of the warehouse's.
    expect((await t.ana.query(api.order.orders.nextSteps, { orderId: id })).fulfillment!.events.map((step) => step.event)).toEqual([]);

    await t.provider(id, "evt_capture_slow", { type: "CAPTURED", chargeId: "ch_slow" });
    expect((await t.fulfill(id, t.ship)).to).toBe("shipped");
  });

  test("cancelling in the window is free: the stock comes back, the fulfillment is cancelled, nothing is captured later", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    await t.authorise(id);
    vi.advanceTimersByTime(10 * 60 * 1000);

    const result = await t.ana.mutation(api.order.orders.cancel, { orderId: id });
    // One step, two machines: the payment's declared link tells the fulfillment, on the same row.
    expect(result).toMatchObject({
      from: "authorised",
      to: "voided",
    });
    expect(await t.order(id)).toMatchObject({
      paymentState: { kind: "voided", reason: "cancelled" },
      fulfillmentState: { kind: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);

    expect(await t.t.run(ctx => ctx.db.query("providerReceipts").collect())).toMatchObject([{ outcome: "released" }]);
    // Leaving `authorised` dropped the window's timer: no capture an hour on.
    expect(await timersOf(t.t, "payment", id)).toEqual([]);
    await advanceTime(t.t, 60 * 60 * 1000);
    expect((await t.order(id)).paymentState.kind).toBe("voided");
  });

  test("after the window, cancel is refused with where it's possible; and only the customer can cancel", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id);
    await advanceTime(t.t, WINDOW_MS + 1_000);
    expect(await errorOf(t.ana.mutation(api.order.orders.cancel, { orderId: id }))).toMatchObject({
      code: "NOT_ACCEPTED",
      reasons: ["CANCEL isn't possible while captured. It's possible from awaiting, authorised."],
    });
    // Someone else's order: the payment's `customer` role, before any guard.
    expect(await errorOf(t.ben.mutation(api.order.orders.cancel, { orderId: id }))).toMatchObject({
      code: "NOT_ALLOWED",
      reasons: ["Only the customer who placed the order can do that."],
    });
    // And the warehouse is a role too.
    expect(await errorOf(t.ana.mutation(api.order.orders.fulfill, { orderId: id, event: { type: "PACK" } }))).toMatchObject({
      code: "NOT_ALLOWED",
      reasons: ["Only the warehouse can do that."],
    });
  });

  test("an order nobody pays for gives its stock back after 30 minutes", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 3);
    expect(await t.stock(t.mug)).toBe(2);
    await advanceTime(t.t, WINDOW_MS + 1_000);
    expect(await t.order(id)).toMatchObject({
      paymentState: { kind: "voided", reason: "unpaid" },
      fulfillmentState: { kind: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);
  });

  test("a capture the card declines voids the order and puts the stock back", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id, "declined_1");
    await advanceTime(t.t, WINDOW_MS + 1_000);
    expect(await t.order(id)).toMatchObject({
      paymentState: { kind: "voided", reason: "declined" },
      fulfillmentState: { kind: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);
  });

  test("a return restocks, and the refund goes through the provider", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    await t.authorise(id);
    await advanceTime(t.t, WINDOW_MS + 1_000);
    for (const event of [{ type: "PACK" }, t.ship, { type: "DELIVERED" }] as const) await t.fulfill(id, event);

    expect(await t.fulfill(id, { type: "RETURN_RECEIVED" })).toMatchObject({
      to: "returned",
    });
    expect(await t.stock(t.mug)).toBe(5);
    await advanceTime(t.t, 1_000);
    expect((await t.order(id)).paymentState).toMatchObject({ kind: "refunded", chargeId: "ch_auth_1" });
  });
});

describe("stock and the provider's events", () => {
  test("the last T-shirt sells once; a cancel puts it back for the next customer", async () => {
    const t = await setup();
    const first = await t.place(t.ana, t.tee, 1);
    expect(await errorOf(t.place(t.ben, t.tee, 1))).toMatchObject({ code: "OUT_OF_STOCK", message: "Only 0 of T-shirt left." });
    // A failed checkout took nothing and made no order: the start's effect threw, so it all rolled back.
    expect(await t.stock(t.tee)).toBe(0);
    expect(await t.t.run((ctx) => ctx.db.query("orders").collect())).toHaveLength(1);
    await t.ana.mutation(api.order.orders.cancel, { orderId: first });
    expect(await t.place(t.ben, t.tee, 1)).toEqual(expect.any(String));
    expect(await t.stock(t.tee)).toBe(0);
  });

  test("the stock is the machine's: an order created from internal code takes it too", async () => {
    // The payment's start takes it, not placeOrder, so no creator can skip it.
    const t = await setup();
    const lines = [{ productId: t.mug, quantity: 4, price: 12 }];
    await created(internalRun(t.ana, (ctx) => payment.create(ctx, { customerId: "ana", lines, total: 48 }, { type: "PLACE" })));
    expect(await t.stock(t.mug)).toBe(1);
  });

  test("a webhook delivered twice runs once, and its event ID can't be reused for another event", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    expect(await t.provider(id, "evt_1", { type: "AUTHORISED", authorisationId: "auth_1" })).toMatchObject({
      status: "done",
      from: "awaiting",
      to: "authorised",
    });
    // Dropped at the boundary, by the app's providerEvents table: the library
    // keeps no request receipts.
    expect(await t.provider(id, "evt_1", { type: "AUTHORISED", authorisationId: "auth_1" })).toEqual({ status: "duplicate" });
    expect(await errorOf(t.provider(id, "evt_1", { type: "CAPTURED", chargeId: "ch_x" }))).toMatchObject({
      code: "EVENT_ID_REUSED",
    });
  });

  test("the provider's events are server events: an unbranded send refuses provider events", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    // As a public endpoint would, if it passed the event through to `send`.
    expect(await errorOf(t.ana.run((ctx) => payment.send(ctx, id, { type: "AUTHORISED", authorisationId: "x" } as never)))).toMatchObject({
      code: "INTERNAL_ONLY",
    });
    expect((await t.order(id)).paymentState.kind).toBe("awaiting");
  });
});

describe("declared links", () => {
  test("a declared link is sent by the library: an effect can't forget it", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    // The effect has no `send`: the transition's `sends` is the send, so a
    // replaced effect still cancels the fulfillment.
    vi.spyOn(codeOf(payment).effects, "expireUnpaid").mockImplementation(async () => ({
      kind: "voided",
      reason: "unpaid",
      voidedAt: Date.now(),
    }));
    await advanceTime(t.t, WINDOW_MS + 1_000);
    expect(await t.order(id)).toMatchObject({
      paymentState: { kind: "voided", reason: "unpaid" },
      fulfillmentState: { kind: "cancelled" },
    });
  });
});

describe("birth is one transaction", () => {
  test("a sibling's role refusal runs before the stock effect, leaving nothing behind", async () => {
    const t = await setup();
    vi.spyOn(codeOf(fulfillment).callers, "customer").mockResolvedValue(false);
    expect(await errorOf(t.ana.mutation(api.order.orders.placeOrder, { lines: [{ productId: t.mug, quantity: 2 }] }))).toMatchObject({
      code: "NOT_ALLOWED",
    });
    expect(await t.stock(t.mug)).toBe(5);
    expect(await t.t.run((ctx) => ctx.db.query("orders").collect())).toEqual([]);
    // Nothing was scheduled, the timers' loop wasn't woken, and nothing was recorded: pruning all history finds no row.
    expect(await t.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
    expect(await listWorkerJobs(t.t)).toEqual([]);
    expect(await t.t.mutation(internal.machines.pruneHistory, { before: Date.now() + 1_000 })).toEqual({ deleted: 0, more: false });
  });

  test("stock writes before a later line fails roll back with the birth", async () => {
    const t = await setup();
    expect(
      await errorOf(
        t.ana.mutation(api.order.orders.placeOrder, {
          lines: [
            { productId: t.mug, quantity: 2 },
            { productId: t.tee, quantity: 2 },
          ],
        }),
      ),
    ).toMatchObject({ code: "OUT_OF_STOCK" });
    expect(await t.stock(t.mug)).toBe(5);
    expect(await t.stock(t.tee)).toBe(1);
    expect(await t.t.run((ctx) => ctx.db.query("orders").collect())).toEqual([]);
  });

  test("a provider event ID can't silently dedupe an event for another order", async () => {
    const t = await setup();
    const first = await t.place(t.ana, t.mug, 1);
    const second = await t.place(t.ben, t.mug, 1);
    const event = { type: "AUTHORISED", authorisationId: "auth_shared" } as const;
    await t.provider(first, "same", event);
    expect(await errorOf(t.provider(second, "same", event))).toMatchObject({ code: "EVENT_ID_REUSED" });
    expect((await t.order(second)).paymentState.kind).toBe("awaiting");
    expect((await listHistoryOf(t.t, "payment", second)).map((step) => step.event)).toEqual(["PLACE"]);
  });
});

test("an unanswered capture needs review and can still settle by webhook", async () => {
  const t = await setup();
  const id = await t.place(t.ana, t.mug, 1);
  await t.authorise(id, "slow_1");
  await advanceTime(t.t, WINDOW_MS + 6 * 60_000);
  expect((await t.order(id)).paymentState.kind).toBe("capture_review");
  expect(await t.stock(t.mug)).toBe(4);
  expect((await t.fulfill(id, { type: "PACK" })).to).toBe("packed");
  expect(await errorOf(t.fulfill(id, t.ship))).toMatchObject({ code: "GUARD_BLOCKED" });
  await t.provider(id, "late", { type: "CAPTURED", chargeId: "late_charge" });
  expect((await t.order(id)).paymentState.kind).toBe("captured");
});

test("a thrown capture callback recovers the provider's result at the deadline", async () => {
  const t = await setup();
  const id = await t.place(t.ana, t.mug, 1);
  await t.authorise(id);
  vi.spyOn(codeOf(payment).effects, "recordCapture")
    .mockRejectedValueOnce(new Error("callback failed"))
    .mockRejectedValueOnce(new Error("reconciliation failed"));
  await advanceTime(t.t, WINDOW_MS + 1_000);
  expect((await t.order(id)).paymentState.kind).toBe("capturing");
  await advanceTime(t.t, 5 * 60_000);
  expect((await t.order(id)).paymentState.kind).toBe("capturing");
  expect(await t.t.query(internal.machines.listFailingTimers, {})).toMatchObject([{ event: "CHECK_CAPTURE", attempts: 1 }]);
  await advanceTime(t.t, 60_000);
  expect((await t.order(id)).paymentState).toMatchObject({ kind: "captured", chargeId: "ch_auth_1" });
});

test("a failed refund callback settles once without restocking a second time", async () => {
  const t = await setup();
  const id = await t.place(t.ana, t.mug, 1);
  await t.authorise(id);
  await advanceTime(t.t, WINDOW_MS + 1_000);
  for (const event of [{ type: "PACK" }, t.ship, { type: "DELIVERED" }] as const) await t.fulfill(id, event);
  vi.spyOn(codeOf(payment).effects, "recordRefund").mockRejectedValueOnce(new Error("callback failed"));
  await t.fulfill(id, { type: "RETURN_RECEIVED" });
  await advanceTime(t.t, 1_000);
  expect((await t.order(id)).paymentState.kind).toBe("refunding");
  await advanceTime(t.t, 5 * 60_000);
  await t.t.action(internal.order.provider.runPayment, { orderId: id, opId: `refund:${id}` });
  expect((await t.order(id)).paymentState.kind).toBe("refunded");
  expect(await t.stock(t.mug)).toBe(5);
  expect(await t.t.run(ctx => ctx.db.query("providerReceipts").collect())).toHaveLength(2);
});

test("reconciling a decline returns the stock and cancels packing", async () => {
  const t = await setup();
  const id = await t.place(t.ana, t.mug, 1);
  await t.authorise(id, "declined_1");
  vi.spyOn(codeOf(payment).effects, "decline").mockRejectedValueOnce(new Error("callback failed"));
  await advanceTime(t.t, WINDOW_MS + 1_000);
  await t.fulfill(id, { type: "PACK" });
  await advanceTime(t.t, 5 * 60_000);
  expect(await t.order(id)).toMatchObject({
    paymentState: { kind: "voided", reason: "declined" },
    fulfillmentState: { kind: "cancelled" },
  });
  expect(await t.stock(t.mug)).toBe(5);
});

test("a provider action starting after review still has a deadline for its callback", async () => {
  const t = await setup();
  const id = await t.place(t.ana, t.mug, 1);
  await t.authorise(id);
  vi.spyOn(codeOf(payment).jobs, "capture").mockResolvedValueOnce(undefined);
  await advanceTime(t.t, WINDOW_MS + 6 * 60_000);
  expect((await t.order(id)).paymentState.kind).toBe("capture_review");
  await t.t.mutation(internal.order.provider.processPayment, { orderId: id, opId: `capture:${id}` });
  await advanceTime(t.t, 5 * 60_000);
  expect((await t.order(id)).paymentState.kind).toBe("captured");
});
