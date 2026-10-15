import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { defineMachine, type MutationCtx } from "../machines";
import { player } from "./player";

// Scenario 7, the parent. A lobby fills up, the host starts a 10-second
// countdown once everyone's ready, and the match runs until one player is
// left. JOIN is the match's step, and it creates the player (`creates`), so
// the match hears of every arrival and the step hands back the new ID; a
// player's LEAVE tells the match (a link to `row.matchId`).
//
// Conditions over children are guards that count the players' rows. Which
// branch of PLAYER_LEFT runs is decided after the leaving player's row is
// saved, so the count already leaves them out. Starting the players and
// telling the winner are links the match's own effects send, to rows they
// found: v2's two follow-ups are gone.

export const COUNTDOWN_MS = 10_000;

export const match = defineMachine(
  {
    name: "match",
    table: "matches",
    initial: "empty",
    events: {
      public: { JOIN: { name: v.string() }, START: {} },
      player: { PLAYER_LEFT: { player: v.id("players") } },
    },
    guards: {
      hasRoom: "The match is full.",
      isHost: "Only the host can start the match.",
      enoughPlayers: "There aren't enough players yet.",
      everyoneReady: "Not everyone is ready.",
      nobodyLeft: "Players are still in the match.",
      oneLeft: "More than one player is still playing.",
    },
    states: {
      empty: {
        label: "Empty",
        on: { JOIN: { to: "waiting", effect: "seatHost", creates: "player", label: "Join" } },
      },
      waiting: {
        label: "Waiting for players",
        on: {
          // No `to`: stays waiting, with a player more.
          JOIN: { guard: "hasRoom", effect: "seatPlayer", creates: "player", label: "Join" },
          START: {
            to: "countdown",
            guard: ["isHost", "enoughPlayers", "everyoneReady"],
            effect: "startCountdown",
            label: "Start",
          },
          PLAYER_LEFT: [
            { to: "abandoned", guard: "nobodyLeft", effect: "abandon", label: "Last one leaves" },
            { effect: "passHost", label: "A player leaves" },
          ],
        },
      },
      countdown: {
        label: "Counting down",
        timers: { GO: { after: COUNTDOWN_MS } },
        on: {
          GO: { to: "in_progress", effect: "startMatch", sends: "player.MATCH_STARTED", label: "Go" },
          PLAYER_LEFT: [
            { to: "abandoned", guard: "nobodyLeft", effect: "abandon", label: "Last one leaves" },
            // Leaving the state cancels its timer; the host passes on if needed.
            { to: "waiting", effect: "passHost", label: "A player leaves" },
          ],
        },
      },
      in_progress: {
        label: "In progress",
        on: {
          // With others still playing, the guard refuses: the refusal is
          // recorded and the player's leave stands. v2 had to accept the news
          // with a stay-put step that wrote the row, or the leave rolled back.
          PLAYER_LEFT: { to: "finished", guard: "oneLeft", effect: "finish", sends: "player.WON", label: "One left" },
        },
      },
      finished: { label: "Finished" },
      abandoned: { label: "Abandoned" },
    },
  },
  {
    guards: {
      hasRoom: async (ctx, { row }) => (await inMatch(ctx, row._id)).length < row.maxPlayers,
      // Who's asking is the caller's identity: here, the player's ID stands in for a user.
      isHost: async (ctx, { state }) => (await ctx.auth.getUserIdentity())?.subject === state.host,
      enoughPlayers: async (ctx, { row }) => (await inMatch(ctx, row._id)).length >= row.minPlayers,
      everyoneReady: async (ctx, { row }) => (await inMatch(ctx, row._id)).every((item) => item.state.kind === "ready"),
      nobodyLeft: async (ctx, { row }) => (await inMatch(ctx, row._id)).length === 0,
      oneLeft: async (ctx, { row }) => (await playing(ctx, row._id)).length === 1,
    },
    effects: {
      seatHost: async (ctx, { id, event }) => ({ host: await seat(ctx, id, event.name) }),
      // Staying put: nothing changes but the players.
      seatPlayer: async (ctx, { id, event }) => {
        await seat(ctx, id, event.name);
      },
      startCountdown: async (_ctx, { state }) => ({ host: state.host }),
      // From waiting (stays) and countdown (back to waiting). The payload
      // says who left; nobodyLeft ran first, so someone's still in.
      passHost: async (ctx, { id, state, event }) => ({
        host: state.host === event.player ? (await inMatch(ctx, id))[0]._id : state.host,
      }),
      // Every ready player starts playing, once the match's row says so.
      startMatch: async (ctx, { id, send }) => {
        const ready = await ctx.db
          .query("players")
          .withIndex("by_match_state", (q) => q.eq("matchId", id).eq("state.kind", "ready"))
          .take(100);
        send(player, ready.map((item) => item._id), { type: "MATCH_STARTED" });
        return { startedAt: Date.now() };
      },
      // The last one standing, told in the same step.
      finish: async (ctx, { id, send }) => {
        const [winner] = await playing(ctx, id);
        send(player, winner._id, { type: "WON" });
        return { winner: winner._id, finishedAt: Date.now() };
      },
      abandon: async () => ({ abandonedAt: Date.now() }),
    },
    // Keeps the refusals too: a PLAYER_LEFT with others still playing.
    history: {},
  },
);

function seat(ctx: MutationCtx, matchId: Id<"matches">, name: string) {
  return player.create(ctx, { matchId, name, state: { kind: "joined" } });
}

/** Players still in the match (not left), in the order they joined. */
async function inMatch(ctx: QueryCtx, matchId: Id<"matches">) {
  const rows = await ctx.db
    .query("players")
    .withIndex("by_match", (q) => q.eq("matchId", matchId))
    .take(100);
  return rows.filter((item) => item.state.kind !== "left");
}

async function playing(ctx: QueryCtx, matchId: Id<"matches">) {
  return await ctx.db
    .query("players")
    .withIndex("by_match_state", (q) => q.eq("matchId", matchId).eq("state.kind", "playing"))
    .take(100);
}
