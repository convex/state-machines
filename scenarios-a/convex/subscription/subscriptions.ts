import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { actorOf } from "../lib/auth";
import type { MutationCtx } from "../machines";
import { plan } from "./states";
import { subscription } from "./subscription";

// The subscription's endpoints: the customer's, and the provider's webhook.

async function own(ctx: MutationCtx, id: Id<"subscriptions">) {
  const actor = await actorOf(ctx);
  const row = await ctx.db.get("subscriptions", id);
  if (row?.accountId !== actor.id) throw new ConvexError({ code: "NOT_FOUND", message: "No such subscription." });
}

// A trial starts at once. There's nothing to charge for 14 days.
export const subscribe = mutation({
  args: { plan },
  handler: async (ctx, args) => {
    const actor = await actorOf(ctx);
    return await subscription.create(ctx, {
      accountId: actor.id,
      providerEventAt: 0,
      state: { kind: "trialing", plan: args.plan },
    });
  },
});

// The customer's events, one endpoint: CHANGE_PLAN, PAUSE, RESUME, CANCEL.
export const change = mutation({
  args: { subscriptionId: v.id("subscriptions"), event: subscription.publicEvents },
  handler: async (ctx, { subscriptionId, event }) => {
    await own(ctx, subscriptionId);
    return await subscription.send(ctx, subscriptionId, event);
  },
});

// The provider's two events. `serverEvents` would take the customer's too.
export const providerEvents = v.union(
  v.object({
    type: v.literal("RENEWED"),
    occurredAt: v.number(),
    periodStart: v.number(),
    periodEnd: v.number(),
  }),
  v.object({ type: v.literal("PAYMENT_FAILED"), occurredAt: v.number(), invoiceId: v.string() }),
);

// The provider's webhooks, after an httpAction has checked the signature. A
// redelivery returns the first result (its event ID is the request ID); an
// event older than one already applied is refused by the `newer` guard.
export const providerEvent = internalMutation({
  args: { subscriptionId: v.id("subscriptions"), eventId: v.string(), event: providerEvents },
  handler: async (ctx, { subscriptionId, eventId, event }) => {
    const result = await subscription.send(ctx, subscriptionId, event, { requestId: eventId });
    if (result.status === "done") {
      const row = (await ctx.db.get("subscriptions", subscriptionId))!;
      await noteProviderEvent(ctx, row, event.occurredAt);
    }
    return result;
  },
});

// The newest provider event applied so far, for the `newer` guard. App data,
// moved on here and nowhere else.
async function noteProviderEvent(ctx: MutationCtx, row: Doc<"subscriptions">, occurredAt: number) {
  if (occurredAt > row.providerEventAt) await ctx.db.patch("subscriptions", row._id, { providerEventAt: occurredAt });
}

export const nextSteps = query({
  args: { subscriptionId: v.id("subscriptions") },
  handler: async (ctx, { subscriptionId }) => await subscription.inspect(ctx, subscriptionId),
});
