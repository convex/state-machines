import { v } from "convex/values";
import { query } from "../_generated/server";
import { mutation } from "../functions";
import { match } from "./match";
import { player } from "./player";

// The lobby's endpoints. Who's asking is the caller's identity (its subject
// stands in for the player's ID), which the match's host role reads.

// Two steps in one mutation: the match is born `empty`, and the host's JOIN
// creates their player. A start transition can't create a row.
export const createMatch = mutation({
  args: { name: v.string(), host: v.string(), minPlayers: v.number(), maxPlayers: v.number(), event: v.optional(match.startEvents.anyone) },
  handler: async (ctx, { host, event, ...fields }) => {
    const created = await match.create(ctx, fields, event ?? { type: "CREATE" });
    if (created.status !== "done") throw new Error(`The match wasn't created: ${JSON.stringify(created)}`);
    const joined = await match.send(ctx, created.id, { type: "JOIN", name: host });
    if (joined.status !== "done" || !joined.created.players?.[0]) throw new Error("The host was not seated.");
    return { matchId: created.id, playerId: joined.created.players[0] };
  },
});

export const join = mutation({
  args: { matchId: v.id("matches"), name: v.string() },
  handler: async (ctx, { matchId, name }) => {
    const result = await match.send(ctx, matchId, { type: "JOIN", name });
    return result.status === "done" ? { ...result, playerId: result.created.players![0] } : result;
  },
});

export const start = mutation({
  args: { matchId: v.id("matches") },
  handler: async (ctx, { matchId }) => await match.send(ctx, matchId, { type: "START" }),
});

export const ready = mutation({
  args: { playerId: v.id("players") },
  handler: async (ctx, { playerId }) => await player.send(ctx, playerId, { type: "READY" }),
});

export const leave = mutation({
  args: { playerId: v.id("players") },
  handler: async (ctx, { playerId }) => await player.send(ctx, playerId, { type: "LEAVE" }),
});

// For the caller: START's host role reads the query's identity.
export const nextSteps = query({
  args: { matchId: v.id("matches") },
  handler: async (ctx, { matchId }) => await match.inspect(ctx, matchId),
});
