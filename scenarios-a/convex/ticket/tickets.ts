import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { clocksFor, firstResponse, lifecycle, resolution } from "./ticket";

// The ticket's endpoints: the customer's and the agents'. Each is one send:
// the links and the clocks' timers are the machines'.

// Opens the ticket with both clocks running. Its create starts all three
// machines and arms the clocks' timers; it needs their data, so a ticket
// can't be made without them.
export const open = mutation({
  args: { subject: v.string(), priority: v.union(v.literal("normal"), v.literal("urgent")) },
  handler: async (ctx, { subject, priority }) => {
    const actor = await actorOf(ctx);
    return await lifecycle.create(ctx, {
      customerId: actor.id,
      subject,
      priority,
      lifecycleState: { kind: "open" },
      ...clocksFor(priority),
    });
  },
});

export const agent = mutation({
  args: {
    ticketId: v.id("tickets"),
    event: v.union(
      v.object({ type: v.literal("AGENT_REPLY") }),
      v.object({ type: v.literal("ASK_CUSTOMER") }),
      v.object({ type: v.literal("HOLD"), reason: v.string() }),
      v.object({ type: v.literal("RELEASE") }),
      v.object({ type: v.literal("SOLVE") }),
    ),
  },
  handler: async (ctx, { ticketId, event }) => {
    const actor = await actorOf(ctx);
    if (!actor.roles.includes("agent")) throw new ConvexError({ code: "FORBIDDEN", message: "Agents only." });
    return await lifecycle.send(ctx, ticketId, event);
  },
});

export const customerReply = mutation({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, { ticketId }) => {
    const actor = await actorOf(ctx);
    const row = await ctx.db.get("tickets", ticketId);
    if (row?.customerId !== actor.id) throw new ConvexError({ code: "NOT_FOUND", message: "No such ticket." });
    return await lifecycle.send(ctx, ticketId, { type: "CUSTOMER_REPLY" });
  },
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
