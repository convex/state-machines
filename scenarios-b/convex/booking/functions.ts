import { v } from "convex/values";
import { query } from "../_generated/server";
import { sendThen } from "../followUps";
import { mutation } from "../functions";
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
    const id = await booking.create(ctx, { slotId, customer });
    const result = await sendThen(booking, ctx, id, { type: "REQUEST" });
    return { id, status: result.status === "transitioned" ? result.to : "requested" };
  },
});

export const send = mutation({
  args: {
    bookingId: v.id("bookings"),
    event: booking.eventValidator,
    expectedRev: v.optional(v.number()),
  },
  handler: async (ctx, { bookingId, event, expectedRev }) =>
    await sendThen(booking, ctx, bookingId, event, { expectedRev }),
});

export const nextSteps = query({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, { bookingId }) => await booking.inspect(ctx, bookingId),
});
