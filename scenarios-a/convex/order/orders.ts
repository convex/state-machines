import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { fulfillment } from "./fulfillment";
import { payment } from "./payment";
import { reserveStock } from "./stock";

// The order's endpoints: the customer's, the warehouse's and the provider's.

// Takes the stock and creates the order, both machines in their start
// states. `create` has no effect, so the stock is taken here, before the
// machines exist, and every way out of the order puts it back.
export const placeOrder = mutation({
  args: { lines: v.array(v.object({ productId: v.id("products"), quantity: v.number() })) },
  handler: async (ctx, { lines }) => {
    const actor = await actorOf(ctx);
    const priced = await reserveStock(ctx, lines);
    const total = priced.reduce((sum, line) => sum + line.price * line.quantity, 0);
    return await payment.create(ctx, {
      customerId: actor.id,
      lines: priced,
      total,
      paymentState: { kind: "awaiting" },
      fulfillmentState: { kind: "unfulfilled" },
    });
  },
});

export const cancel = mutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const actor = await actorOf(ctx);
    const order = await ctx.db.get("orders", orderId);
    if (order?.customerId !== actor.id) throw new ConvexError({ code: "NOT_FOUND", message: "No such order." });
    return await payment.send(ctx, orderId, { type: "CANCEL" });
  },
});

// The warehouse and the carrier.
export const fulfill = mutation({
  args: { orderId: v.id("orders"), event: fulfillment.publicEvents },
  handler: async (ctx, { orderId, event }) => await fulfillment.send(ctx, orderId, event),
});

// The provider's events: from its webhook (an httpAction that checks the
// signature, then runs this) or from provider.ts. A redelivery runs once.
export const providerEvent = internalMutation({
  args: { orderId: v.id("orders"), eventId: v.string(), event: payment.serverEvents },
  handler: async (ctx, { orderId, eventId, event }) =>
    await payment.send(ctx, orderId, event, { requestId: eventId }),
});

// What each machine can do next, and why not. Reactive: both machines are on
// the row, so a payment step re-runs the fulfillment's answer too.
export const nextSteps = query({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => ({
    payment: await payment.inspect(ctx, orderId),
    fulfillment: await fulfillment.inspect(ctx, orderId),
  }),
});
