import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { onEnter, sendThen } from "../followUps";
import { defineMachine } from "../machines";
import { choice } from "../workarounds";
import { player } from "./player";

// Scenario 7, the parent. A lobby fills up, the host starts a 10-second
// countdown once everyone's ready, and the match runs until one player is
// left. JOIN is the match's step, and it creates the player (`starts`), so
// the match hears of every arrival; a player's LEAVE tells the match (a
// declared link on the player's row, `matchId`).
//
// Conditions over children are guards that count the players' rows. Which
// branch of PLAYER_LEFT runs is decided after the leaving player's row is
// saved, so the count already leaves them out.

export const COUNTDOWN_MS = 10_000;

export const match = defineMachine({
  id: "match",
  name: "A match",
  description: "A lobby that fills, counts down and plays until one is left.",
  table: "matches",
  field: "phase",
  rev: "phaseRev",
  initial: "empty",

  events: {
    JOIN: { name: v.string() },
    START: {},
  },
  receives: { PLAYER_LEFT: { from: "player" } },

  guards: {
    hasRoom: { description: "The match is full." },
    isHost: { description: "Only the host can start the match." },
    enoughPlayers: { description: "There aren't enough players yet." },
    everyoneReady: { description: "Not everyone is ready." },
    nobodyLeft: { description: "Players are still in the match." },
    oneLeft: { description: "More than one player is still playing." },
  },

  effects: {
    seatHost: { returns: "waiting", description: "The first player in hosts." },
    seatPlayer: { returns: "waiting", description: "Adds a player." },
    startCountdown: { returns: "countdown", description: "Counts down from 10." },
    passHost: { returns: "waiting", description: "If the host left, the next to have joined hosts." },
    startMatch: { returns: "in_progress", description: "Notes the start." },
    finish: { returns: "finished", description: "The last one standing wins." },
    abandon: { returns: "abandoned", description: "Notes when it emptied." },
  },

  states: {
    empty: {
      label: "Empty",
      on: { JOIN: { to: "waiting", effect: "seatHost", starts: "player", label: "Join" } },
    },
    waiting: {
      label: "Waiting for players",
      on: {
        // No `to`: stays waiting, with a player more.
        JOIN: { guard: "hasRoom", effect: "seatPlayer", starts: "player", label: "Join" },
        START: {
          to: "countdown",
          guard: ["isHost", "enoughPlayers", "everyoneReady"],
          effect: "startCountdown",
          label: "Start",
        },
        PLAYER_LEFT: choice(
          { to: "abandoned", guard: "nobodyLeft", effect: "abandon", label: "Last one leaves" },
          { effect: "passHost", label: "A player leaves" },
        ),
      },
    },
    countdown: {
      label: "Counting down",
      after: { ms: COUNTDOWN_MS, to: "in_progress", effect: "startMatch", label: "Go" },
      on: {
        PLAYER_LEFT: choice(
          { to: "abandoned", guard: "nobodyLeft", effect: "abandon", label: "Last one leaves" },
          // Leaving the state cancels its timer; the host passes on if needed.
          { to: "waiting", effect: "passHost", label: "A player leaves" },
        ),
      },
    },
    in_progress: {
      label: "In progress",
      on: {
        PLAYER_LEFT: choice(
          { to: "finished", guard: "oneLeft", effect: "finish", label: "One left" },
          // A declared link the target refuses rolls the sender back, so a
          // match that has nothing to do still has to accept the news (and
          // writes its row, and bumps its rev).
          { label: "Others still playing" },
        ),
      },
    },
    finished: { label: "Finished", final: true },
    abandoned: { label: "Abandoned", final: true },
  },
}).implement({
  guards: {
    hasRoom: async (ctx, { row }) => (await inMatch(ctx, row._id)).length < row.maxPlayers,
    // The actor is the player asking (the endpoint's job in a real app: auth).
    isHost: (_ctx, { state, actor }) => actor?.id === state.host,
    enoughPlayers: async (ctx, { row }) => (await inMatch(ctx, row._id)).length >= row.minPlayers,
    everyoneReady: async (ctx, { row }) =>
      (await inMatch(ctx, row._id)).every((item) => item.seat.status === "ready"),
    nobodyLeft: async (ctx, { row }) => (await inMatch(ctx, row._id)).length === 0,
    oneLeft: async (ctx, { row }) => (await playing(ctx, row._id)).length === 1,
  },
  effects: {
    seatHost: async (ctx, { row, event }) => ({
      host: await player.create(ctx, { matchId: row._id, name: event.name }),
    }),
    seatPlayer: async (ctx, { row, state, event }) => {
      await player.create(ctx, { matchId: row._id, name: event.name });
      return { host: state.host };
    },
    startCountdown: async (_ctx, { state }) => ({ host: state.host }),
    // From waiting (stays) and countdown (back to waiting). `sender` is the
    // player whose LEAVE sent this; nobodyLeft ran first, so someone's left.
    passHost: async (ctx, { row, state, sender }) => {
      if (state.host !== sender?.id) return { host: state.host };
      return { host: (await inMatch(ctx, row._id))[0]._id };
    },
    startMatch: async () => ({ startedAt: Date.now() }),
    finish: async (ctx, { row }) => ({
      winner: (await playing(ctx, row._id))[0]._id,
      finishedAt: Date.now(),
    }),
    abandon: async () => ({ abandonedAt: Date.now() }),
  },
});

/** Players still in the match (not left), in the order they joined. */
async function inMatch(ctx: QueryCtx, matchId: Id<"matches">) {
  const rows = await ctx.db
    .query("players")
    .withIndex("by_match", (q) => q.eq("matchId", matchId))
    .take(100);
  return rows.filter((item) => item.seat.status !== "left");
}

async function playing(ctx: QueryCtx, matchId: Id<"matches">) {
  return await ctx.db
    .query("players")
    .withIndex("by_match_seat", (q) => q.eq("matchId", matchId).eq("seat.status", "playing"))
    .take(100);
}

// The fan-outs the match can't declare. Every ready player starts playing,
// and the winner the `finish` effect chose is told it won. Both are safe to
// run twice: nobody's ready once the match is running, and WON is guarded.
onEnter("match", ["in_progress"], async (ctx, id) => {
  const ready = await ctx.db
    .query("players")
    .withIndex("by_match_seat", (q) => q.eq("matchId", id as Id<"matches">).eq("seat.status", "ready"))
    .take(100);
  for (const item of ready) await sendThen(player, ctx, item._id, { type: "MATCH_STARTED" });
});
onEnter("match", ["finished"], async (ctx, id) => {
  const phase = (await ctx.db.get("matches", id as Id<"matches">))!.phase;
  if (phase.status === "finished") await sendThen(player, ctx, phase.winner, { type: "WON" });
});
