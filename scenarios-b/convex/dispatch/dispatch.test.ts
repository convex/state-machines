import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, initConvexTest } from "../test.setup";
import { type delivery, OFFER_MS } from "./delivery";

// Scenario 10: offers to drivers in turn with a 30-second timeout, the trip,
// and three ways to keep the driver's position, on convex-test's fake clock.

type DeliveryEvent = Parameters<typeof delivery.send>[2];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const ACCEPT = { type: "ACCEPT" } as const;
const PICK_UP = { type: "PICK_UP", lat: -31.95, lng: 115.86 } as const;

async function setup(...names: string[]) {
  const t = initConvexTest();
  const drivers: Id<"drivers">[] = [];
  for (const name of names) drivers.push(await t.mutation(api.dispatch.functions.addDriver, { name }));
  const order = (name: string) => t.mutation(api.dispatch.functions.createDelivery, { order: name });
  const as = (driverId: Id<"drivers">, deliveryId: Id<"deliveries">, event: DeliveryEvent, expectedRev?: number) =>
    t.mutation(api.dispatch.functions.driverSends, { deliveryId, driverId, event, expectedRev });
  const row = async (deliveryId: Id<"deliveries">) => (await t.run((ctx) => ctx.db.get("deliveries", deliveryId)))!;
  const state = async (deliveryId: Id<"deliveries">) => (await row(deliveryId)).dispatch;
  const available = async (driverId: Id<"drivers">) =>
    (await t.run((ctx) => ctx.db.get("drivers", driverId)))!.available;
  return { t, drivers, order, as, row, state, available };
}

describe("dispatch", () => {
  test("offers it to a driver, who accepts, picks it up and delivers it", async () => {
    const d = await setup("Dee", "Eli");
    const [dee, eli] = d.drivers;
    const pizza = await d.order("Pizza");
    expect(await d.state(pizza)).toEqual({
      status: "offered",
      driver: dee,
      passedOn: [],
      timer: { job: expect.any(String), dueAt: Date.now() + OFFER_MS, attempt: 0 },
    });
    expect(await d.as(eli, pizza, ACCEPT)).toMatchObject({ reasons: ["It's offered to another driver."] });

    await advance(d.t, 20_000);
    await d.as(dee, pizza, ACCEPT);
    expect(await d.state(pizza)).toEqual({ status: "assigned", driver: dee });
    expect(await d.available(dee)).toBe(false);
    // Accepting dropped the offer's timer.
    await advance(d.t, OFFER_MS);
    expect((await d.state(pizza)).status).toBe("assigned");

    await d.as(dee, pizza, PICK_UP);
    await d.as(dee, pizza, { type: "DELIVER" });
    expect(await d.state(pizza)).toEqual({ status: "delivered", driver: dee, deliveredAt: Date.now() });
    expect(await d.available(dee)).toBe(true);
  });

  test("moves on to the next driver after 30 seconds, or a decline, and waits when nobody's left", async () => {
    const d = await setup("Dee", "Eli");
    const [dee, eli] = d.drivers;
    const pizza = await d.order("Pizza");
    await advance(d.t, OFFER_MS);
    // The timer handed it back, and the follow-up offered it on, in one transaction.
    expect(await d.state(pizza)).toMatchObject({ status: "offered", driver: eli, passedOn: [dee] });
    await d.as(eli, pizza, { type: "DECLINE" });
    // Both passed: it waits, though both are free. A second round is a policy
    // the rules don't have.
    expect(await d.state(pizza)).toEqual({ status: "ready_for_pickup", passedOn: [dee, eli] });
  });

  test("never offers one driver two deliveries at once, and offers what's waiting when a driver comes free", async () => {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    const curry = await d.order("Curry");
    expect(await d.state(curry)).toEqual({ status: "ready_for_pickup", passedOn: [] });

    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    await d.as(dee, pizza, { type: "DELIVER" });
    expect(await d.state(curry)).toMatchObject({ status: "offered", driver: dee });

    // A new driver is offered what's waiting too.
    const tea = await d.order("Tea");
    const fay = await d.t.mutation(api.dispatch.functions.addDriver, { name: "Fay" });
    expect(await d.state(tea)).toMatchObject({ status: "offered", driver: fay });
  });

  test("a failed delivery goes back to the shop, and frees the driver", async () => {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    await d.as(dee, pizza, { type: "FAIL", reason: "Nobody home" });
    expect(await d.state(pizza)).toEqual({ status: "failed_delivery", driver: dee, reason: "Nobody home" });
    await d.as(dee, pizza, { type: "RETURN" });
    expect(await d.state(pizza)).toEqual({ status: "returned", returnedAt: Date.now() });
    expect(await d.available(dee)).toBe(true);
  });
});

describe("the driver's position, every few seconds", () => {
  async function onTheWay() {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    return { ...d, dee, pizza };
  }
  const ping = (step: number) => ({ lat: -31.95 + step / 1000, lng: 115.86 });

  test("as a step, every ping bumps the rev, so the driver app's DELIVER gets `conflict`", async () => {
    const d = await onTheWay();
    const seen = (await d.row(d.pizza)).dispatchRev;
    for (let step = 1; step <= 3; step++) {
      await advance(d.t, 3_000);
      await d.t.mutation(api.dispatch.functions.pingAsStep, { deliveryId: d.pizza, driverId: d.dee, ...ping(step) });
    }
    expect(await d.row(d.pizza)).toMatchObject({ dispatchRev: seen + 3, dispatch: { position: ping(3) } });
    expect(await d.as(d.dee, d.pizza, { type: "DELIVER" }, seen)).toEqual({ status: "conflict", rev: seen + 3 });
  });

  test("next to the state on the same row, a ping is app data: no step, no rev, but a new version of the row", async () => {
    const d = await onTheWay();
    const before = await d.row(d.pizza);
    await d.t.mutation(api.dispatch.functions.pingOnRow, { deliveryId: d.pizza, ...ping(1) });
    const after = await d.row(d.pizza);
    expect(after.dispatchRev).toBe(before.dispatchRev);
    expect(after.dispatch).toEqual(before.dispatch);
    // But the row changed, so a step that read it in flight would conflict
    // and retry, and every query that read it runs again.
    expect(after.location).toEqual({ ...ping(1), at: Date.now() });
    expect(await d.as(d.dee, d.pizza, { type: "DELIVER" }, before.dispatchRev)).toMatchObject({ status: "transitioned" });
  });

  test("on a row of its own, a ping never touches the delivery", async () => {
    const d = await onTheWay();
    const before = await d.row(d.pizza);
    for (let step = 1; step <= 3; step++)
      await d.t.mutation(api.dispatch.functions.ping, { deliveryId: d.pizza, ...ping(step) });
    expect(await d.row(d.pizza)).toEqual(before);
    const rows = await d.t.run((ctx) => ctx.db.query("driverLocations").collect());
    expect(rows).toMatchObject([{ deliveryId: d.pizza, ...ping(3) }]);
  });

  test("an agent's shortcut, writing the position into the state, is refused", async () => {
    const d = await onTheWay();
    const state = await d.state(d.pizza);
    expect(
      await codeOf(
        d.t.mutation(patch, {
          table: "deliveries",
          id: d.pizza,
          value: { dispatch: { ...state, position: { ...ping(1), at: 0 } } },
        }),
      ),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
  });
});
