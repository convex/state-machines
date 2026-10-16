import { v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { firstDelivery } from "../lib/webhooks";
import { plan } from "./states";
import { subscription } from "./subscription";

// The subscription's endpoints: the customer's, and the provider's webhook.
// The `customer` role checks that the caller is the subscribed account.

// A trial starts at once. There's nothing to charge for 14 days.
export const subscribe = mutation({
  returns: subscription.results.create,
  args: { event: v.optional(subscription.startEvents.customer), plan },
  handler: async (ctx, { event, plan }) =>
    await subscription.create(ctx, { accountId: (await actorOf(ctx)).id, plan, providerEventAt: 0 }, event ?? { type: "SUBSCRIBE" }),
});

// The customer's events, one endpoint: CHANGE_PLAN, PAUSE, RESUME, CANCEL.
export const change = mutation({
  returns: subscription.results.send,
  args: { subscriptionId: v.id("subscriptions"), event: subscription.events.customer },
  handler: async (ctx, { subscriptionId, event }) => await subscription.send(ctx, subscriptionId, event),
});

// The provider's webhooks, after an httpAction has checked the signature. A
// redelivery stops at its event ID; an event older than one already applied
// is refused by the `newer` guard.
export const providerEvent = internalMutation({
  args: { subscriptionId: v.id("subscriptions"), eventId: v.string(), event: subscription.events.server },
  handler: async (ctx, { subscriptionId, eventId, event }) =>
    (await firstDelivery(ctx, `subscription:${eventId}`, { subscriptionId, event }))
      ? await subscription.send(ctx, subscriptionId, event)
      : { status: "duplicate" as const },
});

export const nextSteps = query({
  returns: subscription.results.inspect,
  args: { subscriptionId: v.id("subscriptions") },
  handler: async (ctx, { subscriptionId }) => await subscription.inspect(ctx, subscriptionId),
});
