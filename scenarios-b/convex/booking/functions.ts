import { compareValues, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { booking } from "./booking";
import { bookingState } from "./states";

// Booking's endpoints. Who's asking is the identity: a customer's subject,
// which the `customer` role checks against the booking, or the front desk's
// role, which the `desk` role checks.

export const createSlot = mutation({
  args: { label: v.string(), startsAt: v.number(), capacity: v.number(), price: v.number() },
  handler: async (ctx, args) => await ctx.db.insert("slots", args),
});

// A booking is born by REQUEST: held if a place is free and nobody's
// waiting, waitlisted if not. One call: v3 created it `requested`, then sent REQUEST.
export const request = mutation({
  args: { slotId: v.id("slots"), customer: v.string(), event: v.optional(booking.startEvents.customer) },
  handler: async (ctx, { slotId, customer, event }) => await booking.create(ctx, { slotId, customer }, event ?? { type: "REQUEST" }),
});

// A customer's row event is CANCEL; REQUEST is only for birth.
export const send = mutation({
  args: { bookingId: v.id("bookings"), event: booking.events.customer, expectedState: v.optional(bookingState) },
  handler: async (ctx, { bookingId, event, expectedState }) => {
    // Keep the app's stale-screen check now that v6 no longer supplies one.
    if (expectedState && compareValues((await ctx.db.get("bookings", bookingId))?.state ?? null, expectedState) !== 0) return { status: "stale" as const };
    return await booking.send(ctx, bookingId, event);
  },
});

// The front desk's.
export const desk = mutation({
  args: { bookingId: v.id("bookings"), event: booking.events.desk },
  handler: async (ctx, { bookingId, event }) => await booking.send(ctx, bookingId, event),
});

// The payment provider's webhook, after an HTTP action checked its signature.
export const paid = internalMutation({
  args: { bookingId: v.id("bookings"), paymentId: v.string() },
  handler: async (ctx, { bookingId, paymentId }) => await booking.send(ctx, bookingId, { type: "PAY", paymentId }),
});

export const nextSteps = query({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, { bookingId }) => await booking.inspect(ctx, bookingId),
});
