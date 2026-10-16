import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import schema from "../schema";

// Scenario 6. A booking holds a place in a slot for 10 minutes, is paid for,
// checked in and completed (or a no-show, or cancelled). A full slot puts it
// on the waitlist, and a place that comes free is offered to the first in
// line for 15 minutes.
//
// A booking is born by REQUEST, and the start's guards pick held or
// waitlisted. Capacity is a guard over a count of other rows. That's safe
// under concurrency because a Convex mutation is serializable: two REQUESTs
// that both counted the same index range conflict, and one retries.
//
// Offering a freed place is a declared link: a step that frees one (a cancel
// from a place-taking state, or a hold or offer running out) sends OFFER, and
// the library finds the first in line once the step is saved. OFFER's guards
// decide, and a refusal is a real outcome, so each send says
// `onRefused: "ignore"`: with the slot's capacity lowered, a place that came
// free isn't free, and the default would roll the cancel back, or leave a
// lapsing hold's timer failing for good (booking.test.ts).

export const HOLD_MS = 10 * 60_000;
export const OFFER_MS = 15 * 60_000;
/** States that take one of the slot's places. An offer keeps its place for its customer. */
export const TAKES_A_PLACE = ["held", "offered", "confirmed", "checked_in"] as const;

const offer = { machine: "booking", event: "OFFER", onRefused: "ignore" } as const;
const cancel = { to: "cancelled", effect: "cancel", sends: [offer], label: "Cancel" } as const;

export const booking = defineMachine(
  schema,
  {
    name: "booking",
    table: "bookings",
    callers: {
      customer: "Only the customer who made this booking can do that.",
      desk: "Only the front desk can do that.",
    },
    events: {
      customer: { REQUEST: {}, CANCEL: {} },
      desk: { CHECK_IN: {}, COMPLETE: {}, NO_SHOW: {} },
      // The payment provider's webhook, through an internalMutation.
      server: { PAY: { paymentId: v.string() } },
      // From the booking whose step freed a place.
      booking: { OFFER: {} },
    },
    guards: {
      placeFree: "The slot is full.",
      nobodyWaiting: "Others are already waiting for a place in this slot.",
      firstInLine: "Someone joined the waitlist before this booking.",
      slotStarted: "The slot hasn't started yet.",
    },
    states: {
      start: {
        on: {
          // The first transition whose guards pass wins.
          REQUEST: [
            { to: "held", guard: ["placeFree", "nobodyWaiting"], label: "Hold a place" },
            { to: "waitlisted", effect: "joinWaitlist", label: "Join the waitlist" },
          ],
        },
      },
      held: {
        label: "Held",
        timers: { HOLD_LAPSED: { after: HOLD_MS } },
        on: {
          PAY: { to: "confirmed", effect: "confirm", label: "Pay" },
          HOLD_LAPSED: { to: "expired", effect: "lapse", sends: [offer], label: "Hold runs out" },
          CANCEL: cancel,
        },
      },
      waitlisted: {
        label: "Waitlisted",
        on: {
          // Only a booking sends it, and the link picked this one. The guards
          // say the same again, so a sender's mistake can't overbook or jump the line.
          OFFER: { to: "offered", guard: ["placeFree", "firstInLine"], effect: "offerPlace", label: "Offered a place" },
          // Leaving the line frees nothing, so it tells nobody.
          CANCEL: { to: "cancelled", effect: "cancel", label: "Cancel" },
        },
      },
      offered: {
        label: "Offered a place",
        timers: { OFFER_LAPSED: { after: OFFER_MS } },
        on: {
          PAY: { to: "confirmed", effect: "confirm", label: "Accept and pay" },
          OFFER_LAPSED: { to: "expired", effect: "lapse", sends: [offer], label: "Offer runs out" },
          CANCEL: cancel,
        },
      },
      confirmed: {
        label: "Confirmed",
        on: {
          CHECK_IN: { to: "checked_in", effect: "checkIn", label: "Check in" },
          NO_SHOW: { to: "no_show", guard: "slotStarted", effect: "markNoShow", label: "Mark a no-show" },
          CANCEL: cancel,
        },
      },
      checked_in: {
        label: "Checked in",
        on: { COMPLETE: { to: "completed", effect: "complete", label: "Complete" } },
      },
      completed: { label: "Completed" },
      no_show: { label: "No-show" },
      cancelled: { label: "Cancelled" },
      expired: { label: "Expired" },
    },
  },
  {
    callers: {
      customer: async (ctx, row) => (await ctx.auth.getUserIdentity())?.subject === row.customer,
      desk: async (ctx) => (await ctx.auth.getUserIdentity())?.role === "desk",
    },
    guards: {
      // Neither a new nor a waitlisted booking takes a place, so the count
      // doesn't include the one asking.
      placeFree: async (ctx, { row }) => {
        const slot = (await ctx.db.get("slots", row.slotId))!;
        return (await placesTaken(ctx.db, row.slotId)) < slot.capacity;
      },
      nobodyWaiting: async (ctx, { row }) => (await firstWaitlisted(ctx.db, row.slotId)) === null,
      firstInLine: async (ctx, { id, row }) => (await firstWaitlisted(ctx.db, row.slotId))?._id === id,
      // Time in a guard: right in a mutation, but a query's inspect won't
      // re-run when the slot starts, only when something it read changes.
      slotStarted: async (ctx, { row }) => Date.now() >= (await ctx.db.get("slots", row.slotId))!.startsAt,
    },
    // Each returns the whole state it enters.
    effects: {
      joinWaitlist: async () => ({ kind: "waitlisted", joinedAt: Date.now() }),
      offerPlace: async () => ({ kind: "offered", offeredAt: Date.now() }),
      confirm: async (ctx, { row, event }) => ({
        kind: "confirmed",
        paymentId: event.paymentId,
        paid: (await ctx.db.get("slots", row.slotId))!.price,
      }),
      checkIn: async (_ctx, { state }) => ({ kind: "checked_in", paymentId: state.paymentId, checkedInAt: Date.now() }),
      complete: async (_ctx, { state }) => ({ kind: "completed", paymentId: state.paymentId, completedAt: Date.now() }),
      markNoShow: async (_ctx, { state }) => ({ kind: "no_show", paymentId: state.paymentId, markedAt: Date.now() }),
      cancel: async (_ctx, { state }) => ({ kind: "cancelled", refunded: state.kind === "confirmed" ? state.paid : 0, cancelledAt: Date.now() }),
      // Both timers: the event says which ran out.
      lapse: async (_ctx, { event }) => ({ kind: "expired", lapsed: event.type === "HOLD_LAPSED" ? "hold" : "offer" }),
    },
    // Runs once the step is saved, so the line it reads no longer has this
    // booking's place in it. v3's effect read the line before its own row was saved.
    links: {
      "booking.OFFER": { to: async ({ db, row }) => (await firstWaitlisted(db, row.slotId))?._id ?? [] },
    },
  },
);

export async function placesTaken(db: DatabaseReader, slotId: Id<"slots">) {
  let taken = 0;
  for (const kind of TAKES_A_PLACE)
    taken += (
      await db
        .query("bookings")
        .withIndex("by_slot_state", (q) => q.eq("slotId", slotId).eq("state.kind", kind))
        .collect()
    ).length;
  return taken;
}

export async function firstWaitlisted(db: DatabaseReader, slotId: Id<"slots">) {
  return await db
    .query("bookings")
    .withIndex("by_slot_state", (q) => q.eq("slotId", slotId).eq("state.kind", "waitlisted"))
    .first();
}
