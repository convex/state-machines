import { v } from "convex/values";
import { query } from "../_generated/server";
import { sendThen } from "../followUps";
import { mutation } from "../functions";
import { delivery, offerWaiting } from "./delivery";

// Dispatch's endpoints. `driverId` stands in for the driver's auth.

export const addDriver = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const id = await ctx.db.insert("drivers", { name, available: true });
    await offerWaiting(ctx);
    return id;
  },
});

export const createDelivery = mutation({
  args: { order: v.string() },
  handler: async (ctx, { order }) => {
    const id = await delivery.create(ctx, { order }, { passedOn: [] });
    await sendThen(delivery, ctx, id, { type: "OFFER" }, { actor: { id: "dispatch" } });
    return id;
  },
});

export const driverSends = mutation({
  args: {
    deliveryId: v.id("deliveries"),
    driverId: v.id("drivers"),
    event: delivery.eventValidator,
    expectedRev: v.optional(v.number()),
  },
  handler: async (ctx, { deliveryId, driverId, event, expectedRev }) =>
    await sendThen(delivery, ctx, deliveryId, event, { actor: { id: driverId }, expectedRev }),
});

// The driver's live position, every few seconds, on the delivery row itself.
// It's app data, so the write guard lets it through (after reading the row
// to check the state didn't change). It doesn't bump the rev or touch
// history. But every ping is a write to the row the machine's steps read,
// and every query that read the row runs again.
export const pingOnRow = mutation({
  args: { deliveryId: v.id("deliveries"), lat: v.number(), lng: v.number() },
  handler: async (ctx, { deliveryId, lat, lng }) => {
    await ctx.db.patch("deliveries", deliveryId, { location: { lat, lng, at: Date.now() } });
  },
});

// What the design invites: the position is picked_up's data, so each ping
// is a step (MOVED, which stays put). Every ping bumps the rev, so any client
// holding an `expectedRev` gets `conflict`, and with history on, every ping
// would be a history row and a receipt.
export const pingAsStep = mutation({
  args: { deliveryId: v.id("deliveries"), driverId: v.id("drivers"), lat: v.number(), lng: v.number() },
  handler: async (ctx, { deliveryId, driverId, lat, lng }) =>
    await delivery.send(ctx, deliveryId, { type: "MOVED", lat, lng }, { actor: { id: driverId } }),
});

// What I'd recommend: the position on a row of its own, so a ping never
// touches the delivery, its steps never conflict with a ping, and a query
// that lists deliveries doesn't re-run every few seconds per driver.
export const ping = mutation({
  args: { deliveryId: v.id("deliveries"), lat: v.number(), lng: v.number() },
  handler: async (ctx, { deliveryId, lat, lng }) => {
    const at = Date.now();
    const row = await ctx.db
      .query("driverLocations")
      .withIndex("by_delivery", (q) => q.eq("deliveryId", deliveryId))
      .unique();
    if (row) await ctx.db.patch("driverLocations", row._id, { lat, lng, at });
    else await ctx.db.insert("driverLocations", { deliveryId, lat, lng, at });
  },
});

// A dispatcher's board: everything on the road, and when it was worked
// out. A query reads every row it returns, so it runs again whenever one of
// them changes, even if what it returns doesn't (scripts/subscriptions.ts).
export const onTheRoad = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("deliveries")
      .withIndex("by_status_driver", (q) => q.eq("dispatch.status", "picked_up"))
      .take(100);
    return { at: Date.now(), orders: rows.map((row) => row.order) };
  },
});

export const nextSteps = query({
  args: { deliveryId: v.id("deliveries"), driverId: v.optional(v.id("drivers")) },
  handler: async (ctx, { deliveryId, driverId }) =>
    await delivery.inspect(ctx, deliveryId, driverId ? { actor: { id: driverId } } : {}),
});
