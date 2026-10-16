import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, created, errorOf, historyOf, initConvexTest, timersOf } from "../test.setup";
import { fulfillment } from "./fulfillment";
import { payment, WINDOW_MS } from "./payment";

// Scenario 1: an order with two machines on one row, a free cancellation
// window, and stock shared by every order. On convex-test, with the real
// scheduler (fake time), the provider's actions and the library's tables.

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
    expect(await timersOf(t.t, "payment", id)).toMatchObject([{ event: "NEVER_PAID", dueAt: Date.now() + WINDOW_MS }]);

    await t.authorise(id);
    expect((await t.order(id)).paymentState).toEqual({ kind: "authorised", authorisationId: "auth_1" });
    // Packing waits for the window: the guard reads the payment's field.
    expect(await t.fulfill(id, { type: "PACK" })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: [expect.stringContaining("can still cancel for free")],
    });

    // The window's timer asks the provider to capture; its answer comes back as an event.
    await advance(t.t, WINDOW_MS + 1_000);
    expect((await t.order(id)).paymentState).toEqual({
      kind: "captured",
      chargeId: "ch_auth_1",
      capturedAt: expect.any(Number),
    });

    for (const event of [{ type: "PACK" }, t.ship, { type: "DELIVERED" }] as const)
      expect((await t.fulfill(id, event)).status, event.type).toBe("done");
    expect((await t.order(id)).fulfillmentState).toEqual({
      kind: "delivered",
      trackingNumber: "DPD123",
      deliveredAt: expect.any(Number),
    });
    expect(await t.stock(t.mug)).toBe(3);
  });

  test("shipping needs the payment captured, and inspect gives the reason, given a payload to try", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id, "slow_1"); // the provider won't answer the capture by itself
    await advance(t.t, WINDOW_MS + 1_000);
    expect((await t.order(id)).paymentState.kind).toBe("capturing");
    expect((await t.fulfill(id, { type: "PACK" })).status).toBe("done");

    expect(await t.fulfill(id, t.ship)).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["The payment hasn't been captured, so it can't ship yet."],
    });
    // SHIP has a payload, so inspect won't decide it without one, though the
    // guard doesn't read it (v3's change 7, still open).
    const steps = await t.warehouse.query(api.order.orders.nextSteps, { orderId: id });
    expect(steps.fulfillment!.events.find((step) => step.event === "SHIP")).toMatchObject({
      allowed: "needs_input",
      reasons: [],
    });
    const tried = await t.warehouse.run((ctx) => fulfillment.inspect(ctx, id, [t.ship]));
    expect(tried!.events.find((step) => step.event === "SHIP")).toMatchObject({
      allowed: false,
      code: "guard_blocked",
      reasons: ["The payment hasn't been captured, so it can't ship yet."],
    });
    // inspect lists only the caller's roles' events: the customer sees none of the warehouse's.
    expect((await t.ana.query(api.order.orders.nextSteps, { orderId: id })).fulfillment!.events.map((step) => step.event)).toEqual(["PLACE"]);

    await t.provider(id, "evt_capture_slow", { type: "CAPTURED", chargeId: "ch_slow" });
    expect((await t.fulfill(id, t.ship)).status).toBe("done");
  });

  test("cancelling in the window is free: the stock comes back, the fulfillment is cancelled, nothing is captured later", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    await t.authorise(id);
    vi.advanceTimersByTime(10 * 60 * 1000);

    const result = await t.ana.mutation(api.order.orders.cancel, { orderId: id });
    // One step, two machines: the payment's declared link tells the fulfillment, on the same row.
    expect(result).toMatchObject({
      status: "done",
      from: "authorised",
      to: "voided",
      sent: [{ machine: "fulfillment", id, event: "ORDER_CANCELLED", status: "done", to: "cancelled" }],
    });
    expect(await t.order(id)).toMatchObject({
      paymentState: { kind: "voided", reason: "cancelled" },
      fulfillmentState: { kind: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);

    // Leaving `authorised` dropped the window's timer: no capture an hour on.
    expect(await timersOf(t.t, "payment", id)).toEqual([]);
    await advance(t.t, 60 * 60 * 1000);
    expect((await t.order(id)).paymentState.kind).toBe("voided");
  });

  test("after the window, cancel is refused with where it's possible; and only the customer can cancel", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id);
    await advance(t.t, WINDOW_MS + 1_000);
    expect(await t.ana.mutation(api.order.orders.cancel, { orderId: id })).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: [`"Cancel" isn't possible while Captured. It's possible from Awaiting payment, Authorised.`],
    });
    // Someone else's order: the payment's `customer` role, before any guard.
    expect(await t.ben.mutation(api.order.orders.cancel, { orderId: id })).toEqual({
      status: "rejected",
      code: "not_allowed",
      reasons: ["Only the customer who placed the order can do that."],
    });
    // And the warehouse is a role too.
    expect(await t.ana.mutation(api.order.orders.fulfill, { orderId: id, event: { type: "PACK" } })).toMatchObject({
      status: "rejected",
      code: "not_allowed",
      reasons: ["Only the warehouse can do that."],
    });
  });

  test("an order nobody pays for gives its stock back after 30 minutes", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 3);
    expect(await t.stock(t.mug)).toBe(2);
    await advance(t.t, WINDOW_MS + 1_000);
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
    await advance(t.t, WINDOW_MS + 1_000);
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
    await advance(t.t, WINDOW_MS + 1_000);
    for (const event of [{ type: "PACK" }, t.ship, { type: "DELIVERED" }] as const) await t.fulfill(id, event);

    expect(await t.fulfill(id, { type: "RETURN_RECEIVED" })).toMatchObject({
      status: "done",
      to: "returned",
      sent: [{ machine: "payment", id, event: "RETURNED", status: "done", to: "refunding" }],
    });
    expect(await t.stock(t.mug)).toBe(5);
    await advance(t.t, 1_000);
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
    // v3 took it in placeOrder, before create, so any other creator had to remember.
    const t = await setup();
    const lines = [{ productId: t.mug, quantity: 4, price: 12 }];
    await created(t.t.run((ctx) => payment.createServer(ctx, { customerId: "ana", lines, total: 48 }, { type: "PLACE" })));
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
    // Dropped at the boundary, by the app's table: v4 keeps no receipts.
    expect(await t.provider(id, "evt_1", { type: "AUTHORISED", authorisationId: "auth_1" })).toEqual({ status: "duplicate" });
    expect(await errorOf(t.provider(id, "evt_1", { type: "CAPTURED", chargeId: "ch_x" }))).toMatchObject({
      code: "EVENT_ID_REUSED",
    });
  });

  test("the provider's events are server events: send refuses them, and only sendServer sends them", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    // As a public endpoint would, if it passed the event through to `send`.
    expect(await errorOf(t.ana.run((ctx) => payment.send(ctx, id, { type: "AUTHORISED", authorisationId: "x" } as never)))).toMatchObject({
      code: "INVALID_EVENT",
    });
    expect((await t.order(id)).paymentState.kind).toBe("awaiting");
  });
});

describe("what v4 changed about links", () => {
  test("a declared link is sent by the library: an effect can't forget it", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    // On v3 an effect that forgot to call `send` left the fulfillment
    // unfulfilled. Here the effect has no `send`: the transition's `sends` is the send.
    vi.spyOn(payment.implementation.effects, "expireUnpaid").mockImplementation(async () => ({
      kind: "voided",
      reason: "unpaid",
      voidedAt: Date.now(),
    }));
    await advance(t.t, WINDOW_MS + 1_000);
    expect(await t.order(id)).toMatchObject({
      paymentState: { kind: "voided", reason: "unpaid" },
      fulfillmentState: { kind: "cancelled" },
    });
  });
});

describe("birth is one transaction", () => {
  test("a sibling's role refusal runs before the stock effect, leaving nothing behind", async () => {
    const t = await setup();
    vi.spyOn(fulfillment.implementation.callers, "customer").mockResolvedValue(false);
    expect(await t.ana.mutation(api.order.orders.placeOrder, { lines: [{ productId: t.mug, quantity: 2 }] })).toMatchObject({
      status: "rejected",
      code: "not_allowed",
    });
    expect(await t.stock(t.mug)).toBe(5);
    expect(await t.t.run((ctx) => ctx.db.query("orders").collect())).toEqual([]);
    expect(await t.t.run((ctx) => ctx.db.query("machineTimers").collect())).toEqual([]);
    expect(await t.t.run((ctx) => ctx.db.query("machineHistory").collect())).toEqual([]);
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
    expect((await historyOf(t.t, "payment", second)).map((step) => step.event)).toEqual(["PLACE"]);
  });
});
