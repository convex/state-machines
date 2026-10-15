import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { onEnter, sendThen, type FollowUpCtx } from "../followUps";
import { defineMachine } from "../machines";
import { choice } from "../workarounds";

// Scenario 6. A booking holds a place in a slot for 10 minutes, is paid for,
// checked in and completed (or a no-show, or cancelled). A full slot puts it
// on the waitlist, and a place that comes free is offered to the first in
// line for 15 minutes.
//
// Capacity is a guard over a count of other rows. That's safe under
// concurrency because a Convex mutation is serializable: two REQUESTs that
// both counted the same index range conflict, and one retries and counts
// again. A counter on the slot would read less, but it needs every way in and
// out of a place-taking state to adjust it, and there are no entry or exit
// effects to hang that on.
//
// Offering a freed place is the part the machine can't hold: the booking to
// offer is a sibling it has to find. It's a follow-up (../followUps.ts) that
// sends OFFER, and OFFER's guards (a place is free, this is the first in
// line) are what keep it right.

export const HOLD_MS = 10 * 60_000;
export const OFFER_MS = 15 * 60_000;
/** States that take one of the slot's places. An offer keeps its place for its customer. */
export const TAKES_A_PLACE = ["held", "offered", "confirmed", "checked_in"] as const;

export const booking = defineMachine({
  id: "booking",
  name: "A booking",
  description: "One place in a time slot: held, paid for and used, or waited for.",
  table: "bookings",
  field: "state",
  rev: "stateRev",
  initial: "requested",

  events: {
    REQUEST: {},
    PAY: { paymentId: v.string() },
    // Sent by the waitlist follow-up. A caller event only because a
    // follow-up isn't a declared link; the guards make it safe from anyone.
    OFFER: {},
    CANCEL: {},
    CHECK_IN: {},
    COMPLETE: {},
    NO_SHOW: {},
  },

  guards: {
    placeFree: { description: "The slot is full." },
    nobodyWaiting: { description: "Others are already waiting for a place in this slot." },
    firstInLine: { description: "Someone joined the waitlist before this booking." },
    slotStarted: { description: "The slot hasn't started yet." },
  },

  effects: {
    joinWaitlist: { returns: "waitlisted", description: "Joins the end of the line." },
    offerPlace: { returns: "offered", description: "Keeps the place for 15 minutes." },
    confirm: { returns: "confirmed", description: "Records the payment." },
    checkIn: { returns: "checked_in", description: "Notes the arrival." },
    complete: { returns: "completed", description: "Notes the end." },
    markNoShow: { returns: "no_show", description: "Keeps the payment." },
    cancel: { returns: "cancelled", description: "Refunds a paid place." },
    expireHold: { returns: "expired", description: "The hold ran out." },
    lapseOffer: { returns: "expired", description: "The offer ran out." },
  },

  groups: {
    cancellable: {
      label: "Can be cancelled",
      states: ["held", "waitlisted", "offered", "confirmed"],
      on: { CANCEL: { to: "cancelled", effect: "cancel", label: "Cancel" } },
    },
  },

  states: {
    requested: {
      label: "Requested",
      description: "Created this mutation. REQUEST holds a place or joins the line.",
      on: {
        // A choice: the first transition whose guards pass wins. A plain
        // list type-checks to never, so `choice` (../workarounds.ts).
        REQUEST: choice(
          { to: "held", guard: ["placeFree", "nobodyWaiting"], label: "Hold a place" },
          { to: "waitlisted", effect: "joinWaitlist", label: "Join the waitlist" },
        ),
      },
    },
    held: {
      label: "Held",
      after: { ms: HOLD_MS, to: "expired", effect: "expireHold", label: "Hold runs out" },
      on: { PAY: { to: "confirmed", effect: "confirm", label: "Pay" } },
    },
    waitlisted: {
      label: "Waitlisted",
      on: {
        OFFER: {
          to: "offered",
          guard: ["placeFree", "firstInLine"],
          effect: "offerPlace",
          label: "Offer a place",
        },
      },
    },
    offered: {
      label: "Offered a place",
      after: { ms: OFFER_MS, to: "expired", effect: "lapseOffer", label: "Offer runs out" },
      on: { PAY: { to: "confirmed", effect: "confirm", label: "Accept and pay" } },
    },
    confirmed: {
      label: "Confirmed",
      on: {
        CHECK_IN: { to: "checked_in", effect: "checkIn", label: "Check in" },
        NO_SHOW: { to: "no_show", guard: "slotStarted", effect: "markNoShow", label: "Mark a no-show" },
      },
    },
    checked_in: {
      label: "Checked in",
      on: { COMPLETE: { to: "completed", effect: "complete", label: "Complete" } },
    },
    completed: { label: "Completed", final: true },
    no_show: { label: "No-show", final: true },
    cancelled: { label: "Cancelled", final: true },
    expired: { label: "Expired", final: true },
  },
}).implement({
  guards: {
    // Neither a requested nor a waitlisted booking takes a place, so the
    // count doesn't include the one asking.
    placeFree: async (ctx, { row }) => {
      const slot = (await ctx.db.get("slots", row.slotId))!;
      return (await placesTaken(ctx, row.slotId)) < slot.capacity;
    },
    nobodyWaiting: async (ctx, { row }) => (await firstWaitlisted(ctx, row.slotId)) === null,
    firstInLine: async (ctx, { row }) => (await firstWaitlisted(ctx, row.slotId))?._id === row._id,
    // Time in a guard: right in a mutation, but a query's inspect won't
    // re-run when the slot starts, only when something it read changes.
    slotStarted: async (ctx, { row }) => Date.now() >= (await ctx.db.get("slots", row.slotId))!.startsAt,
  },
  effects: {
    joinWaitlist: async () => ({ joinedAt: Date.now() }),
    offerPlace: async () => ({ offeredAt: Date.now() }),
    confirm: async (ctx, { row, event }) => ({
      paymentId: event.paymentId,
      paid: (await ctx.db.get("slots", row.slotId))!.price,
    }),
    checkIn: async (_ctx, { state }) => ({ paymentId: state.paymentId, checkedInAt: Date.now() }),
    complete: async (_ctx, { state }) => ({ paymentId: state.paymentId, completedAt: Date.now() }),
    markNoShow: async (_ctx, { state }) => ({ paymentId: state.paymentId, markedAt: Date.now() }),
    // The group's effect sees the union of its four states.
    cancel: async (_ctx, { state }) => ({
      refunded: state.status === "confirmed" ? state.paid : 0,
      cancelledAt: Date.now(),
    }),
    expireHold: async () => ({ lapsed: "hold" as const }),
    lapseOffer: async () => ({ lapsed: "offer" as const }),
  },
});

export async function placesTaken(ctx: QueryCtx, slotId: Id<"slots">) {
  let taken = 0;
  for (const status of TAKES_A_PLACE)
    taken += (
      await ctx.db
        .query("bookings")
        .withIndex("by_slot_status", (q) => q.eq("slotId", slotId).eq("state.status", status))
        .collect()
    ).length;
  return taken;
}

export async function firstWaitlisted(ctx: QueryCtx, slotId: Id<"slots">) {
  return await ctx.db
    .query("bookings")
    .withIndex("by_slot_status", (q) => q.eq("slotId", slotId).eq("state.status", "waitlisted"))
    .first();
}

// The waitlist, as a follow-up: after any step that can free a place, offer
// places to the line until OFFER's guards refuse (no place, or nobody left).
// Leaving `waitlisted` for `cancelled` frees nothing, and that's fine: the
// first OFFER is refused. The rule is "a step that frees a place", but the
// follow-up can only key on the state entered, not the one left.
onEnter("booking", ["cancelled", "expired"], async (ctx, id) => {
  const freed = (await ctx.db.get("bookings", id as Id<"bookings">))!;
  await offerFreedPlaces(ctx, freed.slotId);
});

export async function offerFreedPlaces(ctx: FollowUpCtx, slotId: Id<"slots">) {
  for (;;) {
    const next = await firstWaitlisted(ctx, slotId);
    if (!next) return;
    const result = await sendThen(booking, ctx, next._id, { type: "OFFER" }, { actor: { id: "waitlist" } });
    if (result.status !== "transitioned") return;
  }
}
