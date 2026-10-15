import { v } from "convex/values";
import type { LinkSend } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { defineMachine } from "../machines";

// Scenario 6. A booking holds a place in a slot for 10 minutes, is paid for,
// checked in and completed (or a no-show, or cancelled). A full slot puts it
// on the waitlist, and a place that comes free is offered to the first in
// line for 15 minutes.
//
// Capacity is a guard over a count of other rows. That's safe under
// concurrency because a Convex mutation is serializable: two REQUESTs that
// both counted the same index range conflict, and one retries and counts
// again.
//
// Offering a freed place is a link now: the step that frees it (a cancel, or
// a hold or offer running out) finds the first in line and sends it OFFER,
// in the same transaction. Only a booking can send OFFER, so no caller can,
// and there's no way round it: v2's follow-up, which a plain `send` skipped,
// is gone.

export const HOLD_MS = 10 * 60_000;
export const OFFER_MS = 15 * 60_000;
/** States that take one of the slot's places. An offer keeps its place for its customer. */
export const TAKES_A_PLACE = ["held", "offered", "confirmed", "checked_in"] as const;

export const booking = defineMachine(
  {
    name: "booking",
    table: "bookings",
    initial: "requested",
    events: {
      public: { REQUEST: {}, CANCEL: {}, CHECK_IN: {}, COMPLETE: {}, NO_SHOW: {} },
      // The payment provider's webhook, through an internalMutation. In v2
      // PAY was a caller event, so a customer could confirm a place with a
      // made-up payment ID: KYC's self-approval again, and nothing said so.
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
    groups: {
      cancellable: {
        label: "Can be cancelled",
        states: ["held", "waitlisted", "offered", "confirmed"],
        on: { CANCEL: { to: "cancelled", effect: "cancel", sends: "booking.OFFER", label: "Cancel" } },
      },
    },
    states: {
      requested: {
        label: "Requested",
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
          HOLD_LAPSED: { to: "expired", effect: "lapse", sends: "booking.OFFER", label: "Hold runs out" },
        },
      },
      waitlisted: {
        label: "Waitlisted",
        on: {
          // Only a booking sends it, and it picked this one. The guards say
          // the same again, so a sender's mistake can't overbook or jump the line.
          OFFER: { to: "offered", guard: ["placeFree", "firstInLine"], effect: "offerPlace", label: "Offered a place" },
        },
      },
      offered: {
        label: "Offered a place",
        timers: { OFFER_LAPSED: { after: OFFER_MS } },
        on: {
          PAY: { to: "confirmed", effect: "confirm", label: "Accept and pay" },
          OFFER_LAPSED: { to: "expired", effect: "lapse", sends: "booking.OFFER", label: "Offer runs out" },
        },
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
      completed: { label: "Completed" },
      no_show: { label: "No-show" },
      cancelled: { label: "Cancelled" },
      expired: { label: "Expired" },
    },
  },
  {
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
      // The group's effect sees the union of its four states. Leaving the
      // line frees nothing, so only a place-taking state offers its place.
      cancel: async (ctx, { row, state, send }) => {
        if ((TAKES_A_PLACE as readonly string[]).includes(state.kind)) await offerFreedPlace(ctx, row.slotId, send);
        return { refunded: state.kind === "confirmed" ? state.paid : 0, cancelledAt: Date.now() };
      },
      // Both timers: the event says which ran out.
      lapse: async (ctx, { row, event, send }) => {
        await offerFreedPlace(ctx, row.slotId, send);
        return { lapsed: event.type === "HOLD_LAPSED" ? ("hold" as const) : ("offer" as const) };
      },
    },
  },
);

export async function placesTaken(ctx: QueryCtx, slotId: Id<"slots">) {
  let taken = 0;
  for (const kind of TAKES_A_PLACE)
    taken += (
      await ctx.db
        .query("bookings")
        .withIndex("by_slot_state", (q) => q.eq("slotId", slotId).eq("state.kind", kind))
        .collect()
    ).length;
  return taken;
}

export async function firstWaitlisted(ctx: QueryCtx, slotId: Id<"slots">) {
  return await ctx.db
    .query("bookings")
    .withIndex("by_slot_state", (q) => q.eq("slotId", slotId).eq("state.kind", "waitlisted"))
    .first();
}

// The effect runs before its own row is saved, so this reads the line as it
// is; the freeing booking isn't in it (only a place-taking state calls this).
// OFFER arrives once the row is saved, so its guards see the place free.
async function offerFreedPlace(ctx: QueryCtx, slotId: Id<"slots">, send: LinkSend<"booking">) {
  const next = await firstWaitlisted(ctx, slotId);
  if (next) send(booking, next._id, { type: "OFFER" });
}
