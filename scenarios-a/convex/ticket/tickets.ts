import { v } from "convex/values";
import { query } from "../_generated/server";
import { mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { firstResponse, lifecycle, resolution } from "./ticket";

// The ticket's endpoints: the customer's and the agents'. Each is one send:
// who may send it is the lifecycle's roles, and the links and the clocks'
// timers are the machines'.

// The customer's OPEN starts all three machines; the clocks' starts arm their timers.
export const open = mutation({
  returns: lifecycle.results.create,
  args: { event: v.optional(lifecycle.startEvents.customer), subject: v.string(), priority: v.union(v.literal("normal"), v.literal("urgent")) },
  handler: async (ctx, { event, subject, priority }) =>
    await lifecycle.create(ctx, { customerId: (await actorOf(ctx)).id, subject, priority }, event ?? { type: "OPEN" }),
});

export const agent = mutation({
  returns: lifecycle.results.send,
  args: { ticketId: v.id("tickets"), event: lifecycle.events.agent },
  handler: async (ctx, { ticketId, event }) => await lifecycle.send(ctx, ticketId, event),
});

export const customerReply = mutation({
  returns: lifecycle.results.send,
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, { ticketId }) => await lifecycle.send(ctx, ticketId, { type: "CUSTOMER_REPLY" }),
});

// All three machines' answers. Reactive: they're on one row.
export const nextSteps = query({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, { ticketId }) => ({
    lifecycle: await lifecycle.inspect(ctx, ticketId),
    firstResponse: await firstResponse.inspect(ctx, ticketId),
    resolution: await resolution.inspect(ctx, ticketId),
  }),
});
