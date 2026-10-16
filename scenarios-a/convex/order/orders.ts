import { v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { firstDelivery } from "../lib/webhooks";
import { fulfillment } from "./fulfillment";
import { payment } from "./payment";
import { priceLines } from "./stock";

// The order's endpoints: the customer's, the warehouse's and the provider's.
// Who may do what is the machines' roles, checked before any guard.

// Prices the lines and places the order. PLACE starts both machines, and the
// payment's start takes the stock.
export const placeOrder = mutation({
  returns: payment.results.create,
  args: { event: v.optional(payment.startEvents.customer), lines: v.array(v.object({ productId: v.id("products"), quantity: v.number() })) },
  handler: async (ctx, { event, lines }) => {
    const priced = await priceLines(ctx.db, lines);
    const total = priced.reduce((sum, line) => sum + line.price * line.quantity, 0);
    return await payment.create(ctx, { customerId: (await actorOf(ctx)).id, lines: priced, total }, event ?? { type: "PLACE" });
  },
});

export const cancel = mutation({
  returns: payment.results.send,
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => await payment.send(ctx, orderId, { type: "CANCEL" }),
});

// The warehouse and the carrier.
export const fulfill = mutation({
  returns: fulfillment.results.send,
  args: { orderId: v.id("orders"), event: fulfillment.events.warehouse },
  handler: async (ctx, { orderId, event }) => await fulfillment.send(ctx, orderId, event),
});

// The provider's events: from its webhook (an httpAction that checks the
// signature, then runs this) or from provider.ts. A redelivery runs once.
export const providerEvent = internalMutation({
  args: { orderId: v.id("orders"), eventId: v.string(), event: payment.events.server },
  handler: async (ctx, { orderId, eventId, event }) =>
    (await firstDelivery(ctx, `payment:${eventId}`, { orderId, event })) ? await payment.send(ctx, orderId, event) : { status: "duplicate" as const },
});

// What each machine lets this caller do next, and why not. Reactive: both
// machines are on the row, so a payment step re-runs the fulfillment's answer too.
export const nextSteps = query({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => ({
    payment: await payment.inspect(ctx, orderId),
    fulfillment: await fulfillment.inspect(ctx, orderId),
  }),
});
