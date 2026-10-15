import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { fulfilment } from "./fulfilment";
import { payment } from "./payment";
import { reserveStock } from "./stock";

// The order's endpoints: the customer's, the warehouse's and the provider's.

// Takes the stock and creates the order: payment `awaiting`, fulfilment
// `unfulfilled`. `create` has no guard or effect, so the stock is taken here,
// before the machines exist, and every way out of the order puts it back.
export const placeOrder = mutation({
  args: { lines: v.array(v.object({ productId: v.id("products"), quantity: v.number() })) },
  handler: async (ctx, { lines }) => {
    const actor = await actorOf(ctx);
    const priced = await reserveStock(ctx, lines);
    const total = priced.reduce((sum, line) => sum + line.price * line.quantity, 0);
    // `fulfilmentRev: 0` only satisfies create's type: create sets it itself.
    return await payment.create(ctx, { customerId: actor.id, lines: priced, total, fulfilmentRev: 0 });
  },
});

export const cancel = mutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const actor = await actorOf(ctx);
    const order = await ctx.db.get("orders", orderId);
    if (order?.customerId !== actor.id)
      throw new ConvexError({ code: "NOT_FOUND", message: "No such order." });
    return await payment.send(ctx, orderId, { type: "CANCEL" }, { actor });
  },
});

// The warehouse and the carrier.
export const fulfil = mutation({
  args: { orderId: v.id("orders"), event: fulfilment.eventValidator },
  handler: async (ctx, { orderId, event }) =>
    await fulfilment.send(ctx, orderId, event, { actor: await actorOf(ctx) }),
});

// The provider's events: from its webhook (an httpAction that checks the
// signature, then runs this) or from provider.ts. A redelivery runs once.
export const providerEvent = internalMutation({
  args: { orderId: v.id("orders"), eventId: v.string(), event: payment.eventValidator },
  handler: async (ctx, { orderId, eventId, event }) =>
    await payment.send(ctx, orderId, event, { requestId: eventId, actor: { id: "provider" } }),
});

// What each machine can do next, and why not. Reactive: both machines are on
// the row, so a payment step re-runs the fulfilment's answer too.
export const nextSteps = query({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => ({
    payment: await payment.inspect(ctx, orderId),
    fulfilment: await fulfilment.inspect(ctx, orderId),
  }),
});
