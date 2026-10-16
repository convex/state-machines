import { compareValues, ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { delivery, track, waiting } from "./delivery";
import { deliveryState } from "./states";

// Dispatch's endpoints. The driver's identity is who's asking: the
// delivery's driver role checks it.

// Drivers aren't a machine, so a new one is no step a link could hang on:
// the endpoint offers it what's waiting.
export const addDriver = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const id = await ctx.db.insert("drivers", { name, available: true });
    for (const item of await waiting(ctx.db)) await delivery.send(ctx, item._id, { type: "OFFER" });
    return id;
  },
});

// Create, then OFFER, whose guard finds a driver or leaves it waiting.
export const createDelivery = internalMutation({
  args: { order: v.string(), event: v.optional(delivery.startEvents.server) },
  handler: async (ctx, { order, event }) => {
    const result = await delivery.create(ctx, { order }, event ?? { type: "CREATE" });
    if (result.status !== "done") throw new Error(`Not created: ${JSON.stringify(result)}`);
    await delivery.send(ctx, result.id, { type: "OFFER" });
    return result.id;
  },
});

// The driver's app. `expectedState` is the state it last showed.
export const driverSends = mutation({
  args: { deliveryId: v.id("deliveries"), event: delivery.events.driver, expectedState: v.optional(deliveryState) },
  handler: async (ctx, { deliveryId, event, expectedState }) => {
    // Keep the app's stale-screen check now that v6 no longer supplies one.
    if (expectedState && compareValues((await ctx.db.get("deliveries", deliveryId))?.state ?? null, expectedState) !== 0) return { status: "stale" as const };
    return await delivery.send(ctx, deliveryId, event);
  },
});

// The driver's live position, every few seconds, on a row of its own: a ping
// never touches the delivery, its steps never conflict with one, and a query
// over deliveries doesn't run again for it.
export const ping = mutation({
  args: { deliveryId: v.id("deliveries"), lat: v.number(), lng: v.number() },
  handler: async (ctx, { deliveryId, lat, lng }) => {
    const row = await ctx.db.get("deliveries", deliveryId);
    if (row?.state.kind !== "picked_up" || (await ctx.auth.getUserIdentity())?.subject !== row.state.driver)
      throw new ConvexError({ code: "NOT_YOUR_TRIP", message: "Only this trip's driver can report its position." });
    await track(ctx, deliveryId, lat, lng);
  },
});

// A dispatcher's board: everything on the road, and when it was worked out.
// A query reads every row it returns, so it runs again whenever one of them
// changes (scripts/subscriptions.ts).
export const onTheRoad = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("deliveries")
      .withIndex("by_state_driver", (q) => q.eq("state.kind", "picked_up"))
      .take(100);
    return { at: Date.now(), orders: rows.map((row) => row.order) };
  },
});

export const nextSteps = query({
  args: { deliveryId: v.id("deliveries") },
  handler: async (ctx, { deliveryId }) => await delivery.inspect(ctx, deliveryId),
});
