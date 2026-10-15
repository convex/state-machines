import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { onEnter, sendThen, type FollowUpCtx } from "../followUps";
import { defineMachine } from "../machines";

// Scenario 10. A delivery is offered to one driver at a time for 30 seconds,
// then to the next; an accepted one is picked up and delivered, or fails and
// goes back to the shop.
//
// "After 30 seconds, offer it to the next driver, or wait if nobody's free"
// is a timer with two outcomes, and `after` takes one transition with no
// guard to choose. So the timer only hands the delivery back (ready for
// pickup, the driver on `passedOn`), and a follow-up sends OFFER, whose guard
// finds the next driver or leaves it waiting. A declined offer goes the same
// way, so both end in the same place.
//
// Drivers aren't a machine here: `available` is app data the effects set.

export const OFFER_MS = 30_000;

export const delivery = defineMachine({
  id: "delivery",
  name: "A delivery",
  description: "Offered to drivers in turn, then picked up and delivered, or returned.",
  table: "deliveries",
  field: "dispatch",
  rev: "dispatchRev",
  initial: "ready_for_pickup",

  events: {
    // Sent by the endpoint that creates a delivery, by the follow-up below,
    // and when a driver comes free.
    OFFER: {},
    // The driver's app. The actor is the driver.
    ACCEPT: {},
    DECLINE: {},
    PICK_UP: { lat: v.number(), lng: v.number() },
    // A ping as a step, to compare (functions.ts).
    MOVED: { lat: v.number(), lng: v.number() },
    DELIVER: {},
    FAIL: { reason: v.string() },
    RETURN: {},
  },

  guards: {
    driverFree: { description: "No driver is free who hasn't already passed on it." },
    isOfferedDriver: { description: "It's offered to another driver." },
    isAssignedDriver: { description: "Another driver has it." },
  },

  effects: {
    offerToNext: { returns: "offered", description: "Offers it to the next free driver, for 30 seconds." },
    passOn: { returns: "ready_for_pickup", description: "Notes that the driver passed." },
    assign: { returns: "assigned", description: "The driver's busy now." },
    pickUp: { returns: "picked_up", description: "Notes when and where." },
    move: { returns: "picked_up", description: "Notes where." },
    deliver: { returns: "delivered", description: "The driver's free again." },
    fail: { returns: "failed_delivery", description: "Keeps the reason." },
    giveBack: { returns: "returned", description: "The driver's free again." },
  },

  states: {
    ready_for_pickup: {
      label: "Ready for pickup",
      on: { OFFER: { to: "offered", guard: "driverFree", effect: "offerToNext", label: "Offer" } },
    },
    offered: {
      label: "Offered to a driver",
      after: { ms: OFFER_MS, to: "ready_for_pickup", effect: "passOn", label: "No answer" },
      on: {
        ACCEPT: { to: "assigned", guard: "isOfferedDriver", effect: "assign", label: "Accept" },
        DECLINE: { to: "ready_for_pickup", guard: "isOfferedDriver", effect: "passOn", label: "Decline" },
      },
    },
    assigned: {
      label: "Assigned",
      on: { PICK_UP: { to: "picked_up", guard: "isAssignedDriver", effect: "pickUp", label: "Pick up" } },
    },
    picked_up: {
      label: "Picked up",
      on: {
        MOVED: { guard: "isAssignedDriver", effect: "move", label: "Moved" },
        DELIVER: { to: "delivered", guard: "isAssignedDriver", effect: "deliver", label: "Deliver" },
        FAIL: { to: "failed_delivery", guard: "isAssignedDriver", effect: "fail", label: "Can't deliver" },
      },
    },
    failed_delivery: {
      label: "Delivery failed",
      on: { RETURN: { to: "returned", guard: "isAssignedDriver", effect: "giveBack", label: "Back at the shop" } },
    },
    delivered: { label: "Delivered", final: true },
    returned: { label: "Returned", final: true },
  },
}).implement({
  guards: {
    driverFree: async (ctx, { state }) => (await nextDriver(ctx, state.passedOn)) !== null,
    isOfferedDriver: (_ctx, { state, actor }) => actor?.id === state.driver,
    isAssignedDriver: (_ctx, { state, actor }) => actor?.id === state.driver,
  },
  effects: {
    offerToNext: async (ctx, { state }) => ({
      driver: (await nextDriver(ctx, state.passedOn))!._id,
      passedOn: state.passedOn,
    }),
    passOn: async (_ctx, { state }) => ({ passedOn: [...state.passedOn, state.driver] }),
    assign: async (ctx, { state }) => {
      await ctx.db.patch("drivers", state.driver, { available: false });
      return { driver: state.driver };
    },
    pickUp: async (_ctx, { state, event }) => ({
      driver: state.driver,
      pickedUpAt: Date.now(),
      position: { lat: event.lat, lng: event.lng, at: Date.now() },
    }),
    // Staying put means returning all of picked_up's data again. `...state`
    // type-checks, and the library refuses it at runtime: it has `status`.
    move: async (_ctx, { state, event }) => ({
      driver: state.driver,
      pickedUpAt: state.pickedUpAt,
      position: { lat: event.lat, lng: event.lng, at: Date.now() },
    }),
    deliver: async (ctx, { state }) => {
      await free(ctx, state.driver);
      return { driver: state.driver, deliveredAt: Date.now() };
    },
    fail: async (_ctx, { state, event }) => ({ driver: state.driver, reason: event.reason }),
    giveBack: async (ctx, { state }) => {
      await free(ctx, state.driver);
      return { returnedAt: Date.now() };
    },
  },
});

/**
 * The first available driver who hasn't passed on this delivery and isn't
 * holding another offer. Two deliveries choosing at once both read the
 * "offered to this driver" range, so one of them conflicts and chooses again.
 */
export async function nextDriver(ctx: QueryCtx, passedOn: readonly Id<"drivers">[]) {
  for await (const driver of ctx.db.query("drivers").withIndex("by_available", (q) => q.eq("available", true))) {
    if (passedOn.includes(driver._id)) continue;
    const holding = await ctx.db
      .query("deliveries")
      .withIndex("by_status_driver", (q) => q.eq("dispatch.status", "offered").eq("dispatch.driver", driver._id))
      .first();
    if (!holding) return driver;
  }
  return null;
}

async function free(ctx: MutationCtx, driverId: Id<"drivers">) {
  await ctx.db.patch("drivers", driverId, { available: true });
}

// The other half of the timer and of DECLINE: offer it to the next driver,
// in the same transaction. If nobody's free, OFFER is refused and it waits.
onEnter("delivery", ["ready_for_pickup"], async (ctx, id) => {
  await sendThen(delivery, ctx, id as Id<"deliveries">, { type: "OFFER" }, { actor: { id: "dispatch" } });
});

// A driver who comes free is offered what's waiting, oldest first. Another
// row the step has to find, so another follow-up.
onEnter("delivery", ["delivered", "returned"], async (ctx) => await offerWaiting(ctx));

export async function offerWaiting(ctx: FollowUpCtx) {
  const waiting = await ctx.db
    .query("deliveries")
    .withIndex("by_status_driver", (q) => q.eq("dispatch.status", "ready_for_pickup"))
    .take(20);
  for (const item of waiting)
    await sendThen(delivery, ctx, item._id, { type: "OFFER" }, { actor: { id: "dispatch" } });
}
