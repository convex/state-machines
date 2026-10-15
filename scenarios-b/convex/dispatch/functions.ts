import { v } from "convex/values";
import { query } from "../_generated/server";
import { mutation } from "../functions";
import { delivery, track, waiting } from "./delivery";
import { deliveryState } from "./states";

// Dispatch's endpoints. The driver's identity is who's asking: the
// delivery's driver guards read it.

// Drivers aren't a machine, so a new one is no step a link could hang on:
// the endpoint offers it what's waiting.
export const addDriver = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const id = await ctx.db.insert("drivers", { name, available: true });
    for (const item of await waiting(ctx)) await delivery.send(ctx, item._id, { type: "OFFER" });
    return id;
  },
});

// Create, then OFFER, whose guard finds a driver or leaves it waiting.
export const createDelivery = mutation({
  args: { order: v.string() },
  handler: async (ctx, { order }) => {
    const id = await delivery.create(ctx, { order, state: { kind: "ready_for_pickup", passedOn: [] } });
    await delivery.send(ctx, id, { type: "OFFER" });
    return id;
  },
});

// The driver's app. `expectedState` is the state it last showed.
export const driverSends = mutation({
  args: { deliveryId: v.id("deliveries"), event: delivery.publicEvents, expectedState: v.optional(deliveryState) },
  handler: async (ctx, { deliveryId, event, expectedState }) => await delivery.send(ctx, deliveryId, event, { expectedState }),
});

// The driver's live position, every few seconds, on a row of its own: a ping
// never touches the delivery, its steps never conflict with one, and a query
// over deliveries doesn't run again for it.
export const ping = mutation({
  args: { deliveryId: v.id("deliveries"), lat: v.number(), lng: v.number() },
  handler: async (ctx, { deliveryId, lat, lng }) => await track(ctx, deliveryId, lat, lng),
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
