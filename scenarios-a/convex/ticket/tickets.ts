import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { mutation, type MutationCtx } from "../functions";
import { actorOf } from "../lib/auth";
import { align } from "../lib/dueAt";
import { firstResponse, resolution, ticket } from "./ticket";

// The ticket's endpoints: the customer's and the agents'. Each send aligns
// the clocks it moved (lib/dueAt.ts), its own row and every row its links
// told, which here is the same row.

type Lifecycle = Parameters<typeof ticket.send>[2];
async function step(ctx: MutationCtx, id: Id<"tickets">, event: Lifecycle, actor: { id: string }) {
  const result = await ticket.send(ctx, id, event, { actor });
  await align(ctx, { machine: ticket.id, id }, result);
  return result;
}

// Opens the ticket, then starts both clocks: create() starts sibling
// machines only in a state with no data and no timer, and has no effect or
// link to start them itself. A ticket made without these two sends has
// clocks that never run, and its first reply throws (ticket.test.ts).
export const open = mutation({
  args: { subject: v.string(), priority: v.union(v.literal("normal"), v.literal("urgent")) },
  handler: async (ctx, { subject, priority }) => {
    const actor = await actorOf(ctx);
    const id = await ticket.create(ctx, { customerId: actor.id, subject, priority });
    for (const clock of [firstResponse, resolution]) {
      const result = await clock.send(ctx, id, { type: "START" });
      await align(ctx, { machine: clock.id, id }, result);
    }
    return id;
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
    if (!actor.roles?.includes("agent")) throw new ConvexError({ code: "FORBIDDEN", message: "Agents only." });
    return await step(ctx, ticketId, event, actor);
  },
});

export const customerReply = mutation({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, { ticketId }) => {
    const actor = await actorOf(ctx);
    const row = await ctx.db.get("tickets", ticketId);
    if (row?.customerId !== actor.id) throw new ConvexError({ code: "NOT_FOUND", message: "No such ticket." });
    return await step(ctx, ticketId, { type: "CUSTOMER_REPLY" }, actor);
  },
});

// All three machines' answers. Reactive: they're on one row.
export const nextSteps = query({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, { ticketId }) => ({
    lifecycle: await ticket.inspect(ctx, ticketId),
    firstResponse: await firstResponse.inspect(ctx, ticketId),
    resolution: await resolution.inspect(ctx, ticketId),
  }),
});
