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
// v5 restarts `after` on re-entry. Keep the explicit `at` deadline because
// the driver's app can show that deadline as its countdown.

export const OFFER_MS = 30_000;
const freed = [{ machine: "delivery", event: "DRIVER_FREE", onRefused: "ignore" }] as const;

export const delivery = defineMachine(
  schema,
  {
    name: "delivery",
    history: false,
    table: "deliveries",
    callers: { driver: "Only the driver holding this delivery can do that." },
    events: {
      driver: { ACCEPT: {}, DECLINE: {}, PICK_UP: { lat: v.number(), lng: v.number() }, DELIVER: {}, FAIL: { reason: v.string() }, RETURN: {} },
      // Only dispatch endpoints offer an order. These aren't driver's events.
      server: { CREATE: {}, OFFER: {} },
      delivery: { DRIVER_FREE: {} },
    },
    guards: { driverFree: "No driver is free who hasn't already passed on it." },
    labels: {
      CREATE: "Create", OFFER: "Offer", DRIVER_FREE: "A driver comes free", ACCEPT: "Accept", DECLINE: "Decline", NO_ANSWER: "No answer",
      PICK_UP: "Pick up", DELIVER: "Deliver", FAIL: "Cannot deliver", RETURN: "Back at the shop",
    },
    states: {
      start: { on: { CREATE: { to: "ready_for_pickup", effect: "ready" } } },
      ready_for_pickup: {
        label: "Ready for pickup",
        on: {
          OFFER: { to: "offered", guard: "driverFree", effect: "offerToNext" },
          DRIVER_FREE: { to: "offered", guard: "driverFree", effect: "offerToNext" },
        },
      },
      offered: {
        label: "Offered to a driver",
        timers: { NO_ANSWER: { at: "expiresAt" } },
        on: {
          ACCEPT: { to: "assigned", effect: "assign" },
          DECLINE: [
            { to: "offered", guard: "driverFree", effect: "offerToNext" },
            { to: "ready_for_pickup", effect: "passOn" },
          ],
          NO_ANSWER: [
            { to: "offered", guard: "driverFree", effect: "offerToNext" },
            { to: "ready_for_pickup", effect: "passOn" },
          ],
        },
      },
      assigned: {
        label: "Assigned",
        on: { PICK_UP: { to: "picked_up", effect: "pickUp" } },
      },
      picked_up: {
        label: "Picked up",
        on: {
          DELIVER: { to: "delivered", effect: "deliver", sends: freed },
          FAIL: { to: "failed_delivery", effect: "fail" },
        },
      },
      failed_delivery: {
        label: "Delivery failed",
        on: { RETURN: { to: "returned", effect: "giveBack", sends: freed } },
      },
      delivered: { label: "Delivered" },
      returned: { label: "Returned" },
    },
  },
  {
    callers: {
      // Callers get the subject ID, but row is still typed as birth fields.
      // Read the current state once to check who holds this delivery.
      driver: async (ctx, { id }) => {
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
        targets: async ({ db, state }) =>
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
