import { v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { bookingState } from "./states";
import { booking } from "./booking";

// Booking's endpoints. Like the root's, these don't authenticate.

export const createSlot = mutation({
  args: { label: v.string(), startsAt: v.number(), capacity: v.number(), price: v.number() },
  handler: async (ctx, args) => await ctx.db.insert("slots", args),
});

// A new booking holds a place if one's free and nobody's waiting, and joins
// the line if not. Two steps in one mutation: create in `requested`, then
// REQUEST, whose guards choose.
export const request = mutation({
  args: { slotId: v.id("slots"), customer: v.string() },
  handler: async (ctx, { slotId, customer }) => {
    const id = await booking.create(ctx, { slotId, customer, state: { kind: "requested" } });
    const result = await booking.send(ctx, id, { type: "REQUEST" });
    return { id, kind: result.status === "done" ? result.to : "requested" };
  },
});

// What a customer or the front desk can send: the machine's public events.
// PAY and OFFER aren't among them.
export const send = mutation({
  args: { bookingId: v.id("bookings"), event: booking.publicEvents, expectedState: v.optional(bookingState) },
  handler: async (ctx, { bookingId, event, expectedState }) => await booking.send(ctx, bookingId, event, { expectedState }),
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
