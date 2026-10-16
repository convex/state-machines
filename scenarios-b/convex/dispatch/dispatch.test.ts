import { callbacks } from "../../capture.setup";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, initConvexTest } from "../test.setup";
import { delivery, OFFER_MS } from "./delivery";

// Scenario 10: offers to drivers in turn with a 30-second timeout, the trip,
// and the driver's position on a table of its own, on convex-test's fake clock.

type DriverEvent = (typeof delivery)["events"]["driver"]["type"];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const ACCEPT = { type: "ACCEPT" } as const;
const PICK_UP = { type: "PICK_UP", lat: -31.95, lng: 115.86 } as const;

async function setup(...names: string[]) {
  const t = initConvexTest();
  const drivers: Id<"drivers">[] = [];
  for (const name of names) drivers.push(await t.mutation(internal.dispatch.functions.addDriver, { name }));
  const order = (name: string) => t.mutation(internal.dispatch.functions.createDelivery, { order: name });
  // The driver's app: the driver's identity is who's asking.
  const as = (driverId: Id<"drivers">, deliveryId: Id<"deliveries">, event: DriverEvent, expectedState?: unknown) =>
    t
      .withIdentity({ subject: driverId })
      .mutation(api.dispatch.functions.driverSends, { deliveryId, event, expectedState: expectedState as never });
  const row = async (deliveryId: Id<"deliveries">) => (await t.run((ctx) => ctx.db.get("deliveries", deliveryId)))!;
  const state = async (deliveryId: Id<"deliveries">) => (await row(deliveryId)).state;
  const available = async (driverId: Id<"drivers">) => (await t.run((ctx) => ctx.db.get("drivers", driverId)))!.available;
  return { t, drivers, order, as, row, state, available };
}

describe("dispatch", () => {
  test("offers it to a driver, who accepts, picks it up and delivers it", async () => {
    const d = await setup("Dee", "Eli");
    const [dee, eli] = d.drivers;
    const pizza = await d.order("Pizza");
    expect(await d.state(pizza)).toEqual({ kind: "offered", driver: dee, passedOn: [], expiresAt: Date.now() + OFFER_MS });
    expect(await d.as(eli, pizza, ACCEPT)).toMatchObject({ reasons: ["Only the driver holding this delivery can do that."] });

    await advance(d.t, 20_000);
    await d.as(dee, pizza, ACCEPT);
    expect(await d.state(pizza)).toEqual({ kind: "assigned", driver: dee });
    expect(await d.available(dee)).toBe(false);
    // Accepting left `offered`, which cancelled its timer.
    await advance(d.t, OFFER_MS);
    expect((await d.state(pizza)).kind).toBe("assigned");

    await d.as(dee, pizza, PICK_UP);
    await d.as(dee, pizza, { type: "DELIVER" });
    expect(await d.state(pizza)).toEqual({ kind: "delivered", driver: dee, deliveredAt: Date.now() });
    expect(await d.available(dee)).toBe(true);
  });

  test("a waiting order's offer bug rolls back delivery and driver release", async () => {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    const curry = await d.order("Curry");
    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    vi.spyOn(callbacks(delivery).effects, "offerToNext").mockImplementationOnce(async (ctx) => {
      await ctx.db.patch("drivers", dee, { name: "Partial offer" });
      throw new Error("Dispatch offer broke.");
    });
    expect(await codeOf(d.as(dee, pizza, { type: "DELIVER" }))).toBe("Dispatch offer broke.");
    expect((await d.state(pizza)).kind).toBe("picked_up");
    expect((await d.state(curry)).kind).toBe("ready_for_pickup");
    expect(await d.available(dee)).toBe(false);
    expect((await d.t.run((ctx) => ctx.db.get("drivers", dee)))!.name).toBe("Dee");
    // Even a physically completed delivery needs the whole step retried.
    expect(await d.as(dee, pizza, { type: "DELIVER" })).toMatchObject({ status: "done" });
    expect((await d.state(pizza)).kind).toBe("delivered");
    expect(await d.state(curry)).toMatchObject({ kind: "offered", driver: dee });
  });

  test("moves on to the next driver after 30 seconds, or a decline, and waits when nobody's left", async () => {
    const d = await setup("Dee", "Eli");
    const [dee, eli] = d.drivers;
    const pizza = await d.order("Pizza");
    await advance(d.t, OFFER_MS);
    // The timer chose: the next driver, with a fresh 30 seconds.
    expect(await d.state(pizza)).toEqual({ kind: "offered", driver: eli, passedOn: [dee], expiresAt: Date.now() + OFFER_MS });
    const steps = await d.t.withIdentity({ subject: eli }).query(api.dispatch.functions.nextSteps, { deliveryId: pizza });
    expect(steps!.timers).toMatchObject([{ event: "NO_ANSWER", dueAt: Date.now() + OFFER_MS }]);
    expect(await d.as(eli, pizza, { type: "DECLINE" })).toMatchObject({ status: "done", to: "ready_for_pickup" });
    // Both passed: it waits, though both are free. A second round is a policy
    // the rules don't have.
    expect(await d.state(pizza)).toEqual({ kind: "ready_for_pickup", passedOn: [dee, eli] });
  });

  test("never offers one driver two deliveries at once, and offers what's waiting when a driver comes free", async () => {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    const curry = await d.order("Curry");
    expect(await d.state(curry)).toEqual({ kind: "ready_for_pickup", passedOn: [] });

    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    // The step that frees Dee tells the oldest delivery waiting.
    expect(await d.as(dee, pizza, { type: "DELIVER" })).toMatchObject({
      to: "delivered",
    });
    expect(await d.state(curry)).toMatchObject({ kind: "offered", driver: dee });

    // A new driver is offered what's waiting too, by the endpoint that adds them.
    const tea = await d.order("Tea");
    const fay = await d.t.mutation(internal.dispatch.functions.addDriver, { name: "Fay" });
    expect(await d.state(tea)).toMatchObject({ kind: "offered", driver: fay });
  });

  test("every timeout gets a fresh deadline, including the second and third drivers", async () => {
    const d = await setup("Dee", "Eli", "Fay");
    const pizza = await d.order("Pizza");
    for (let index = 0; index < d.drivers.length; index++) {
      expect(await d.state(pizza)).toMatchObject({ kind: "offered", driver: d.drivers[index], expiresAt: Date.now() + OFFER_MS });
      await advance(d.t, OFFER_MS - 1);
      expect((await d.state(pizza)).kind).toBe("offered");
      await advance(d.t, 1);
    }
    expect(await d.state(pizza)).toEqual({ kind: "ready_for_pickup", passedOn: d.drivers });
  });

  test("declining halfway through an offer gives the next driver a full 30 seconds", async () => {
    const d = await setup("Dee", "Eli");
    const pizza = await d.order("Pizza");
    await advance(d.t, OFFER_MS / 2);
    await d.as(d.drivers[0], pizza, { type: "DECLINE" });
    await advance(d.t, OFFER_MS / 2);
    expect(await d.state(pizza)).toMatchObject({ kind: "offered", driver: d.drivers[1] });
    await advance(d.t, OFFER_MS / 2);
    expect((await d.state(pizza)).kind).toBe("ready_for_pickup");
  });

  test("inspect shows driver events only to the driver holding the offer or assignment", async () => {
    const d = await setup("Dee", "Eli");
    const pizza = await d.order("Pizza");
    const steps = (subject: string) => d.t.withIdentity({ subject }).query(api.dispatch.functions.nextSteps, { deliveryId: pizza });
    expect(await steps(d.drivers[1])).toBeNull();
    expect((await steps(d.drivers[0]))!.events.map((step) => step.event)).toEqual(["ACCEPT", "DECLINE", "PICK_UP", "DELIVER", "FAIL", "RETURN"]);
    await d.as(d.drivers[0], pizza, ACCEPT);
    expect(await d.as(d.drivers[1], pizza, PICK_UP)).toMatchObject({ code: "NOT_ALLOWED" });
    expect(await codeOf(d.as(d.drivers[0], pizza, { type: "OFFER" } as never))).toMatch(/Validator error/);
  });

  test("a failed delivery goes back to the shop, and frees the driver", async () => {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    await d.as(dee, pizza, { type: "FAIL", reason: "Nobody home" });
    expect(await d.state(pizza)).toEqual({ kind: "failed_delivery", driver: dee, reason: "Nobody home" });
    await d.as(dee, pizza, { type: "RETURN" });
    expect(await d.state(pizza)).toEqual({ kind: "returned", returnedAt: Date.now() });
    expect(await d.available(dee)).toBe(true);
  });

  test("DRIVER_FREE comes only from a delivery", async () => {
    const d = await setup("Dee");
    const pizza = await d.order("Pizza");
    expect(await codeOf(d.as(d.drivers[0], pizza, { type: "DRIVER_FREE" } as never))).toMatch(/Validator error/);
  });
});

describe("the driver's position, every few seconds, on a row of its own", () => {
  async function onTheWay() {
    const d = await setup("Dee");
    const [dee] = d.drivers;
    const pizza = await d.order("Pizza");
    await d.as(dee, pizza, ACCEPT);
    await d.as(dee, pizza, PICK_UP);
    return { ...d, dee, pizza };
  }
  const ping = (step: number) => ({ lat: -31.95 + step / 1000, lng: 115.86 });

  test("a ping never touches the delivery, so the driver app's expectedState still holds", async () => {
    const d = await onTheWay();
    const before = await d.row(d.pizza);
    for (let step = 1; step <= 3; step++) {
      await advance(d.t, 3_000);
      await d.t.withIdentity({ subject: d.dee }).mutation(api.dispatch.functions.ping, { deliveryId: d.pizza, ...ping(step) });
    }
    expect(await d.row(d.pizza)).toEqual(before);
    const rows = await d.t.run((ctx) => ctx.db.query("driverLocations").collect());
    expect(rows).toMatchObject([{ deliveryId: d.pizza, ...ping(3) }]);
    // v2's ping as a step bumped the rev, so this got `conflict` after three
    // pings. The state the app saw is still the state.
    expect(await d.as(d.dee, d.pizza, { type: "DELIVER" }, before.state)).toMatchObject({ status: "done" });
  });

  test("pick-up records the first position, and a stale click is still refused", async () => {
    const d = await onTheWay();
    expect(await d.t.run((ctx) => ctx.db.query("driverLocations").collect())).toMatchObject([
      { deliveryId: d.pizza, lat: PICK_UP.lat, lng: PICK_UP.lng },
    ]);
    const seen = { kind: "assigned", driver: d.dee };
    expect(await d.as(d.dee, d.pizza, { type: "DELIVER" }, seen)).toEqual({ status: "stale" });
  });

  test("only the current trip's driver can report its position", async () => {
    const d = await onTheWay();
    const args = { deliveryId: d.pizza, ...ping(1) };
    expect(await codeOf(d.t.mutation(api.dispatch.functions.ping, args))).toBe("NOT_YOUR_TRIP");
    expect(await codeOf(d.t.withIdentity({ subject: "someone_else" }).mutation(api.dispatch.functions.ping, args))).toBe("NOT_YOUR_TRIP");
    await d.as(d.dee, d.pizza, { type: "DELIVER" });
    expect(await codeOf(d.t.withIdentity({ subject: d.dee }).mutation(api.dispatch.functions.ping, args))).toBe("NOT_YOUR_TRIP");
  });

  test("an agent's shortcut, writing the position into the state, is refused", async () => {
    const d = await onTheWay();
    const state = await d.state(d.pizza);
    expect(
      await codeOf(
        d.t.mutation(patch, {
          table: "deliveries",
          id: d.pizza,
          value: { state: { ...state, position: { ...ping(1), at: 0 } } },
        }),
      ),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
  });
});
