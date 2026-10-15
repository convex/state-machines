import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, errorOf, initConvexTest } from "../test.setup";
import { WINDOW_MS } from "./payment";

// Scenario 1: an order with two machines on one row, a free cancellation
// window, and stock shared by every order. On convex-test, with the real
// scheduler (fake time), the provider's actions and the history component.

type PaymentEvent = (typeof internal.order.orders.providerEvent)["_args"]["event"];
type FulfilEvent = (typeof api.order.orders.fulfil)["_args"]["event"];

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
  const warehouse = t.withIdentity({ subject: "warehouse" });
  const place = (who: typeof ana, productId: Id<"products">, quantity: number) =>
    who.mutation(api.order.orders.placeOrder, { lines: [{ productId, quantity }] });
  const order = (id: Id<"orders">) => t.run(async (ctx) => (await ctx.db.get("orders", id))!);
  const stock = (id: Id<"products">) => t.run(async (ctx) => (await ctx.db.get("products", id))!.stock);
  const provider = (orderId: Id<"orders">, eventId: string, event: PaymentEvent) =>
    t.mutation(internal.order.orders.providerEvent, { orderId, eventId, event });
  const authorise = (orderId: Id<"orders">, authorisationId = "auth_1") =>
    provider(orderId, `evt_auth_${orderId}`, { type: "AUTHORISED", authorisationId });
  const fulfil = (orderId: Id<"orders">, event: FulfilEvent) =>
    warehouse.mutation(api.order.orders.fulfil, { orderId, event });
  const ship = { type: "SHIP", carrier: "DPD", trackingNumber: "DPD123" } as const;
  return { t, mug, tee, ana, ben, place, order, stock, provider, authorise, fulfil, ship };
}

describe("the order's two machines", () => {
  test("placed, authorised, captured when the window closes, then packed, shipped and delivered", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    expect(await t.stock(t.mug)).toBe(3);
    expect(await t.order(id)).toMatchObject({
      total: 24,
      payment: { status: "awaiting", timer: { attempt: 0 } },
      fulfilment: { status: "unfulfilled" },
      paymentRev: 0,
      fulfilmentRev: 0,
    });

    await t.authorise(id);
    expect((await t.order(id)).payment).toMatchObject({ status: "authorised", authorisationId: "auth_1" });
    // Packing waits for the window: the guard reads the payment's field.
    expect(await t.fulfil(id, { type: "PACK" })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: [expect.stringContaining("can still cancel for free")],
    });

    // The window's timer asks the provider to capture; its answer comes back as an event.
    await advance(t.t, WINDOW_MS + 1_000);
    expect((await t.order(id)).payment).toEqual({
      status: "captured",
      chargeId: "ch_auth_1",
      capturedAt: expect.any(Number),
    });

    for (const event of [{ type: "PACK" }, t.ship, { type: "DELIVERED" }] as const)
      expect((await t.fulfil(id, event)).status, event.type).toBe("transitioned");
    expect((await t.order(id)).fulfilment).toEqual({
      status: "delivered",
      trackingNumber: "DPD123",
      deliveredAt: expect.any(Number),
    });
    expect(await t.stock(t.mug)).toBe(3);
  });

  test("shipping needs the payment captured, and inspect gives the reason until it is", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id, "slow_1"); // the provider won't answer the capture by itself
    await advance(t.t, WINDOW_MS + 1_000);
    expect((await t.order(id)).payment.status).toBe("capturing");
    expect((await t.fulfil(id, { type: "PACK" })).status).toBe("transitioned");

    expect(await t.fulfil(id, t.ship)).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["The payment hasn't been captured, so it can't ship yet."],
    });
    const steps = await t.t.query(api.order.orders.nextSteps, { orderId: id });
    // The guard doesn't need SHIP's payload, so inspect can answer without it.
    expect(steps.fulfilment!.events.find((step) => step.event === "SHIP")).toMatchObject({
      allowed: false,
      code: "guard_blocked",
      reasons: ["The payment hasn't been captured, so it can't ship yet."],
    });

    await t.provider(id, "evt_capture_slow", { type: "CAPTURED", chargeId: "ch_slow" });
    expect((await t.fulfil(id, t.ship)).status).toBe("transitioned");
  });

  test("cancelling in the window is free: the stock comes back, the fulfilment is cancelled, nothing is captured later", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    await t.authorise(id);
    vi.advanceTimersByTime(10 * 60 * 1000);

    const result = await t.ana.mutation(api.order.orders.cancel, { orderId: id });
    // One step, two machines: the payment's cancel tells the fulfilment, on the same row.
    expect(result).toMatchObject({
      status: "transitioned",
      from: "authorised",
      to: "voided",
      sent: [{ machine: "fulfilment", id, event: "ORDER_CANCELLED", to: "cancelled" }],
    });
    expect(await t.order(id)).toMatchObject({
      payment: { status: "voided", reason: "cancelled" },
      fulfilment: { status: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);

    // Leaving `authorised` dropped the window's timer: no capture an hour on.
    await advance(t.t, 60 * 60 * 1000);
    expect((await t.order(id)).payment.status).toBe("voided");
  });

  test("after the window, cancel is refused with where it's possible", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id);
    await advance(t.t, WINDOW_MS + 1_000);
    expect(await t.ana.mutation(api.order.orders.cancel, { orderId: id })).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: [`"Cancel" isn't possible while Captured. It's possible from Awaiting payment, Authorised.`],
    });
    // Someone else's order isn't theirs to cancel (the endpoint's check, not the machine's).
    expect(await errorOf(t.ben.mutation(api.order.orders.cancel, { orderId: id }))).toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("an order nobody pays for gives its stock back after 30 minutes", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 3);
    expect(await t.stock(t.mug)).toBe(2);
    await advance(t.t, WINDOW_MS + 1_000);
    expect(await t.order(id)).toMatchObject({
      payment: { status: "voided", reason: "unpaid" },
      fulfilment: { status: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);
  });

  test("a capture the card declines voids the order and puts the stock back", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    await t.authorise(id, "declined_1");
    await advance(t.t, WINDOW_MS + 1_000);
    expect(await t.order(id)).toMatchObject({
      payment: { status: "voided", reason: "declined" },
      fulfilment: { status: "cancelled" },
    });
    expect(await t.stock(t.mug)).toBe(5);
  });

  test("a return restocks, and the refund goes through the provider", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 2);
    await t.authorise(id);
    await advance(t.t, WINDOW_MS + 1_000);
    for (const event of [{ type: "PACK" }, t.ship, { type: "DELIVERED" }] as const) await t.fulfil(id, event);

    expect(await t.fulfil(id, { type: "RETURN_RECEIVED" })).toMatchObject({
      status: "transitioned",
      to: "returned",
      sent: [{ machine: "payment", id, event: "RETURNED", to: "refunding" }],
    });
    expect(await t.stock(t.mug)).toBe(5);
    await advance(t.t, 1_000);
    expect((await t.order(id)).payment).toMatchObject({ status: "refunded", chargeId: "ch_auth_1" });
  });
});

describe("stock and the provider's events", () => {
  test("the last T-shirt sells once; a cancel puts it back for the next customer", async () => {
    const t = await setup();
    const first = await t.place(t.ana, t.tee, 1);
    expect(await errorOf(t.place(t.ben, t.tee, 1))).toMatchObject({ code: "OUT_OF_STOCK" });
    // A failed checkout took nothing: the mutation rolled back.
    expect(await t.stock(t.tee)).toBe(0);
    await t.ana.mutation(api.order.orders.cancel, { orderId: first });
    expect(await t.place(t.ben, t.tee, 1)).toEqual(expect.any(String));
    expect(await t.stock(t.tee)).toBe(0);
  });

  test("a webhook delivered twice runs once, and its event ID can't be reused for another event", async () => {
    const t = await setup();
    const id = await t.place(t.ana, t.mug, 1);
    expect(await t.provider(id, "evt_1", { type: "AUTHORISED", authorisationId: "auth_1" })).toMatchObject({
      status: "transitioned",
      rev: 1,
    });
    expect(await t.provider(id, "evt_1", { type: "AUTHORISED", authorisationId: "auth_1" })).toEqual({
      status: "duplicate",
      rev: 1,
      from: "awaiting",
      to: "authorised",
    });
    expect(await errorOf(t.provider(id, "evt_1", { type: "CAPTURED", chargeId: "ch_x" }))).toMatchObject({
      code: "REQUEST_ID_REUSED",
    });
  });
});
