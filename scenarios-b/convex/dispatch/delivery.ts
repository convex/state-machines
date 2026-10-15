import type { Auth } from "convex/server";
import { v } from "convex/values";
import type { LinkSend } from "../../../convex/lib/machine";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { defineMachine, type MutationCtx } from "../machines";

// Scenario 10. A delivery is offered to one driver at a time for 30 seconds,
// then to the next; an accepted one is picked up and delivered, or fails and
// goes back to the shop.
//
// "After 30 seconds, offer it to the next driver, or wait if nobody's free"
// is a timer with two outcomes. The timer is an event, so it takes a guarded
// list like any other: the next driver, or back to waiting. A decline goes
// the same way. v2's timer could only hand the delivery back, and a
// follow-up offered it on.
//
// A driver who comes free is offered the oldest delivery waiting: the step
// that frees them finds it and tells it (DRIVER_FREE). Drivers aren't a
// machine here: `available` is app data the effects set.

export const OFFER_MS = 30_000;

export const delivery = defineMachine(
  {
    name: "delivery",
    table: "deliveries",
    initial: "ready_for_pickup",
    events: {
      public: {
        // The dispatcher's: a new order, a new driver. Its guard finds a
        // free driver or refuses, so it's safe from anyone.
        OFFER: {},
        // The driver's app. The caller's identity is the driver.
        ACCEPT: {},
        DECLINE: {},
        // Where it was picked up: the first position of the trip.
        PICK_UP: { lat: v.number(), lng: v.number() },
        DELIVER: {},
        FAIL: { reason: v.string() },
        RETURN: {},
      },
      // Another delivery's step freed its driver. The same rule as OFFER,
      // but an event has one kind of sender, so it has a name of its own.
      delivery: { DRIVER_FREE: {} },
    },
    guards: {
      driverFree: "No driver is free who hasn't already passed on it.",
      isOfferedDriver: "It's offered to another driver.",
      isAssignedDriver: "Another driver has it.",
    },
    states: {
      ready_for_pickup: {
        label: "Ready for pickup",
        on: {
          OFFER: { to: "offered", guard: "driverFree", effect: "offerToNext", label: "Offer" },
          DRIVER_FREE: { to: "offered", guard: "driverFree", effect: "offerToNext", label: "A driver comes free" },
        },
      },
      offered: {
        label: "Offered to a driver",
        timers: { NO_ANSWER: { after: OFFER_MS } },
        on: {
          ACCEPT: { to: "assigned", guard: "isOfferedDriver", effect: "assign", label: "Accept" },
          // Back into `offered` restarts the 30 seconds, for the next driver.
          DECLINE: [
            { to: "offered", guard: ["isOfferedDriver", "driverFree"], effect: "offerToNext", label: "Decline" },
            { to: "ready_for_pickup", guard: "isOfferedDriver", effect: "passOn", label: "Decline" },
          ],
          NO_ANSWER: [
            { to: "offered", guard: "driverFree", effect: "offerToNext", label: "No answer" },
            { to: "ready_for_pickup", effect: "passOn", label: "No answer" },
          ],
        },
      },
      assigned: {
        label: "Assigned",
        on: { PICK_UP: { to: "picked_up", guard: "isAssignedDriver", effect: "pickUp", label: "Pick up" } },
      },
      picked_up: {
        label: "Picked up",
        on: {
          DELIVER: { to: "delivered", guard: "isAssignedDriver", effect: "deliver", sends: "delivery.DRIVER_FREE", label: "Deliver" },
          FAIL: { to: "failed_delivery", guard: "isAssignedDriver", effect: "fail", label: "Can't deliver" },
        },
      },
      failed_delivery: {
        label: "Delivery failed",
        on: {
          RETURN: { to: "returned", guard: "isAssignedDriver", effect: "giveBack", sends: "delivery.DRIVER_FREE", label: "Back at the shop" },
        },
      },
      delivered: { label: "Delivered" },
      returned: { label: "Returned" },
    },
  },
  {
    guards: {
      driverFree: async (ctx, { state }) => (await nextDriver(ctx, passedOn(state))) !== null,
      isOfferedDriver: async (ctx, { state }) => (await caller(ctx)) === state.driver,
      isAssignedDriver: async (ctx, { state }) => (await caller(ctx)) === state.driver,
    },
    effects: {
      // From waiting, or from an offer the driver passed on.
      offerToNext: async (ctx, { state }) => ({
        driver: (await nextDriver(ctx, passedOn(state)))!._id,
        passedOn: passedOn(state),
      }),
      passOn: async (_ctx, { state }) => ({ passedOn: passedOn(state) }),
      assign: async (ctx, { state }) => {
        await ctx.db.patch("drivers", state.driver, { available: false });
        return { driver: state.driver };
      },
      pickUp: async (ctx, { id, state, event }) => {
        await track(ctx, id, event.lat, event.lng);
        return { driver: state.driver, pickedUpAt: Date.now() };
      },
      deliver: async (ctx, { state, send }) => {
        await free(ctx, state.driver, send);
        return { driver: state.driver, deliveredAt: Date.now() };
      },
      fail: async (_ctx, { state, event }) => ({ driver: state.driver, reason: event.reason }),
      giveBack: async (ctx, { state, send }) => {
        await free(ctx, state.driver, send);
        return { returnedAt: Date.now() };
      },
    },
  },
);

type Waiting = Extract<Doc<"deliveries">["state"], { kind: "ready_for_pickup" | "offered" }>;
/** Who's passed on it, counting the driver it's offered to now. */
const passedOn = (state: Waiting) => (state.kind === "offered" ? [...state.passedOn, state.driver] : state.passedOn);
const caller = async (ctx: { auth: Auth }) => (await ctx.auth.getUserIdentity())?.subject;

/**
 * The first available driver who hasn't passed on this delivery and isn't
 * holding another offer. Two deliveries choosing at once both read the
 * "offered to this driver" range, so one of them conflicts and chooses again.
 */
export async function nextDriver(ctx: QueryCtx, passed: readonly Id<"drivers">[]) {
  for await (const driver of ctx.db.query("drivers").withIndex("by_available", (q) => q.eq("available", true))) {
    if (passed.includes(driver._id)) continue;
    const holding = await ctx.db
      .query("deliveries")
      .withIndex("by_state_driver", (q) => q.eq("state.kind", "offered").eq("state.driver", driver._id))
      .first();
    if (!holding) return driver;
  }
  return null;
}

/** Deliveries nobody has, oldest first. */
export async function waiting(ctx: QueryCtx) {
  return await ctx.db
    .query("deliveries")
    .withIndex("by_state_driver", (q) => q.eq("state.kind", "ready_for_pickup"))
    .take(20);
}

// The driver's free again, and the oldest delivery waiting that they haven't
// passed on is told. It arrives once this step's row is saved.
async function free(ctx: MutationCtx, driverId: Id<"drivers">, send: LinkSend<"delivery">) {
  await ctx.db.patch("drivers", driverId, { available: true });
  const next = (await waiting(ctx)).find((item) => item.state.kind === "ready_for_pickup" && !item.state.passedOn.includes(driverId));
  if (next) send(delivery, next._id, { type: "DRIVER_FREE" });
}

/** The driver's position, on its own row: a write that never touches the delivery. */
export async function track(ctx: MutationCtx, deliveryId: Id<"deliveries">, lat: number, lng: number) {
  const at = Date.now();
  const row = await ctx.db
    .query("driverLocations")
    .withIndex("by_delivery", (q) => q.eq("deliveryId", deliveryId))
    .unique();
  if (row) await ctx.db.patch("driverLocations", row._id, { lat, lng, at });
  else await ctx.db.insert("driverLocations", { deliveryId, lat, lng, at });
}
