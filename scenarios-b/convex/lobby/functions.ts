import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { sendThen } from "../followUps";
import { mutation, type MutationCtx } from "../functions";
import { match } from "./match";
import { player } from "./player";

// The lobby's endpoints. The player's ID stands in for auth: it's the actor.

export const createMatch = mutation({
  args: { name: v.string(), host: v.string(), minPlayers: v.number(), maxPlayers: v.number() },
  handler: async (ctx, { host, ...fields }) => {
    const matchId = await match.create(ctx, fields);
    await sendThen(match, ctx, matchId, { type: "JOIN", name: host });
    return { matchId, playerId: await newest(ctx, matchId) };
  },
});

export const join = mutation({
  args: { matchId: v.id("matches"), name: v.string() },
  handler: async (ctx, { matchId, name }) => {
    const result = await sendThen(match, ctx, matchId, { type: "JOIN", name });
    // A step can't hand back what its effect made, so find the new player.
    return result.status === "transitioned" ? { ...result, playerId: await newest(ctx, matchId) } : result;
  },
});

export const start = mutation({
  args: { matchId: v.id("matches"), playerId: v.id("players") },
  handler: async (ctx, { matchId, playerId }) =>
    await sendThen(match, ctx, matchId, { type: "START" }, { actor: { id: playerId } }),
});

export const ready = mutation({
  args: { playerId: v.id("players") },
  handler: async (ctx, { playerId }) => await sendThen(player, ctx, playerId, { type: "READY" }),
});

export const leave = mutation({
  args: { playerId: v.id("players") },
  handler: async (ctx, { playerId }) => await sendThen(player, ctx, playerId, { type: "LEAVE" }),
});

export const nextSteps = query({
  args: { matchId: v.id("matches"), playerId: v.optional(v.id("players")) },
  handler: async (ctx, { matchId, playerId }) =>
    await match.inspect(ctx, matchId, playerId ? { actor: { id: playerId } } : {}),
});

async function newest(ctx: MutationCtx, matchId: Id<"matches">) {
  const row = await ctx.db
    .query("players")
    .withIndex("by_match", (q) => q.eq("matchId", matchId))
    .order("desc")
    .first();
  return row!._id;
}
