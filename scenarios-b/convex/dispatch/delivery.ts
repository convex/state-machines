import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { MutationCtx } from "../functions";
import schema from "../schema";

// Scenario 10. One driver's offer at a time, then pickup, delivery or return.
// A timeout and a decline take the same guarded list: offer to the next
// free driver, or wait. Drivers' availability is ordinary app data.
//
// v4 doesn't re-enter on `to: "offered"`, so an `after` timer would fire
// only for the first driver. Keep an explicit deadline and use `at` instead.
// The driver's app can also show that deadline as its countdown.

export const OFFER_MS = 30_000;
const freed = [{ machine: "delivery", event: "DRIVER_FREE" }] as const;

export const delivery = defineMachine(
  schema,
  {
    name: "delivery",
    table: "deliveries",
    callers: { driver: "Only the driver holding this delivery can do that." },
    events: {
      driver: { ACCEPT: {}, DECLINE: {}, PICK_UP: { lat: v.number(), lng: v.number() }, DELIVER: {}, FAIL: { reason: v.string() }, RETURN: {} },
      // Only dispatch endpoints offer an order. These aren't driver's events.
      server: { CREATE: {}, OFFER: {} },
      delivery: { DRIVER_FREE: {} },
    },
    guards: { driverFree: "No driver is free who hasn't already passed on it." },
    states: {
      start: { on: { CREATE: { to: "ready_for_pickup", effect: "ready", label: "Create" } } },
      ready_for_pickup: {
        label: "Ready for pickup",
        on: {
          OFFER: { to: "offered", guard: "driverFree", effect: "offerToNext", label: "Offer" },
          DRIVER_FREE: { to: "offered", guard: "driverFree", effect: "offerToNext", label: "A driver comes free" },
        },
      },
      offered: {
        label: "Offered to a driver",
        timers: { NO_ANSWER: { at: "expiresAt" } },
        on: {
          ACCEPT: { to: "assigned", effect: "assign", label: "Accept" },
          DECLINE: [
            { to: "offered", guard: "driverFree", effect: "offerToNext", label: "Decline" },
            { to: "ready_for_pickup", effect: "passOn", label: "Decline" },
          ],
          NO_ANSWER: [
            { to: "offered", guard: "driverFree", effect: "offerToNext", label: "No answer" },
            { to: "ready_for_pickup", effect: "passOn", label: "No answer" },
          ],
        },
      },
      assigned: {
        label: "Assigned",
        on: { PICK_UP: { to: "picked_up", effect: "pickUp", label: "Pick up" } },
      },
      picked_up: {
        label: "Picked up",
        on: {
          DELIVER: { to: "delivered", effect: "deliver", sends: freed, label: "Deliver" },
          FAIL: { to: "failed_delivery", effect: "fail", label: "Can't deliver" },
        },
      },
      failed_delivery: {
        label: "Delivery failed",
        on: { RETURN: { to: "returned", effect: "giveBack", sends: freed, label: "Back at the shop" } },
      },
      delivered: { label: "Delivered" },
      returned: { label: "Returned" },
    },
  },
  {
    callers: {
      // CallerFn only types the fields supplied at birth, but send/inspect
      // supply the full row. Narrow that extra _id, then read a typed row.
      // A driver can't create this machine, so a start has no driver role.
      driver: async (ctx, row) => {
        if (!("_id" in row) || typeof row._id !== "string") return false;
        const id = ctx.db.normalizeId("deliveries", row._id);
        const current = id && (await ctx.db.get("deliveries", id));
        return !!current && "driver" in current.state && (await ctx.auth.getUserIdentity())?.subject === current.state.driver;
      },
    },
    guards: { driverFree: async (ctx, { state }) => (await nextDriver(ctx.db, passedOn(state))) !== null },
    effects: {
      ready: async () => ({ kind: "ready_for_pickup", passedOn: [] }),
      offerToNext: async (ctx, { state }) => ({
        kind: "offered",
        driver: (await nextDriver(ctx.db, passedOn(state)))!._id,
        passedOn: passedOn(state),
        expiresAt: Date.now() + OFFER_MS,
      }),
      passOn: async (_ctx, { state }) => ({ kind: "ready_for_pickup", passedOn: passedOn(state) }),
      assign: async (ctx, { state }) => {
        await ctx.db.patch("drivers", state.driver, { available: false });
        return { kind: "assigned", driver: state.driver };
      },
      pickUp: async (ctx, { id, state, event }) => {
        await track(ctx, id, event.lat, event.lng);
        return { kind: "picked_up", driver: state.driver, pickedUpAt: Date.now() };
      },
      deliver: async (ctx, { state }) => {
        await ctx.db.patch("drivers", state.driver, { available: true });
        return { kind: "delivered", driver: state.driver, deliveredAt: Date.now() };
      },
      fail: async (_ctx, { state, event }) => ({ kind: "failed_delivery", driver: state.driver, reason: event.reason }),
      giveBack: async (ctx, { state }) => {
        await ctx.db.patch("drivers", state.driver, { available: true });
        return { kind: "returned", returnedAt: Date.now() };
      },
    },
    links: {
      // The driver is already free and this delivery is saved. If there's
      // no eligible waiting order the declaration sends to nobody.
      "delivery.DRIVER_FREE": {
        to: async ({ db, state }) =>
          (await waiting(db)).find((item) => item.state.kind === "ready_for_pickup" && !item.state.passedOn.includes(state.driver))?._id ?? [],
      },
    },
  },
);

type Waiting = Extract<Doc<"deliveries">["state"], { kind: "ready_for_pickup" | "offered" }>;
/** Who's passed on it, counting the driver it's offered to now. */
const passedOn = (state: Waiting) => (state.kind === "offered" ? [...state.passedOn, state.driver] : state.passedOn);

// Choosing an offer reads the driver's other offers. Convex's conflict
// detection retries concurrent choices, so one driver never holds two.
export async function nextDriver(db: DatabaseReader, passed: readonly Id<"drivers">[]) {
  for await (const driver of db.query("drivers").withIndex("by_available", (q) => q.eq("available", true))) {
    if (passed.includes(driver._id)) continue;
    const holding = await db
      .query("deliveries")
      .withIndex("by_state_driver", (q) => q.eq("state.kind", "offered").eq("state.driver", driver._id))
      .first();
    if (!holding) return driver;
  }
  return null;
}

/** Deliveries nobody has, oldest first. The 20-row bound is a demo limit. */
export async function waiting(db: DatabaseReader) {
  return await db.query("deliveries").withIndex("by_state_driver", (q) => q.eq("state.kind", "ready_for_pickup")).take(20);
}

/** A ping writes its own row and never touches the delivery. */
export async function track(ctx: MutationCtx, deliveryId: Id<"deliveries">, lat: number, lng: number) {
  const at = Date.now();
  const row = await ctx.db.query("driverLocations").withIndex("by_delivery", (q) => q.eq("deliveryId", deliveryId)).unique();
  if (row) await ctx.db.patch("driverLocations", row._id, { lat, lng, at });
  else await ctx.db.insert("driverLocations", { deliveryId, lat, lng, at });
}
