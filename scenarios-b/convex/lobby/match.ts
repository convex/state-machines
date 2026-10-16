import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import schema from "../schema";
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
// telling the winner are declared links: the library sends them once the
// match's row is saved, to the rows their `to` finds.

export const COUNTDOWN_MS = 10_000;

export const match = defineMachine(
  schema,
  {
    name: "match",
    table: "matches",
    // Nobody signs in to a lobby: v3's events were public, and isHost reads
    // the identity's subject as the player's ID.
    callers: { anyone: "Anyone can." },
    events: {
      anyone: { CREATE: {}, JOIN: { name: v.string() }, START: {} },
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
      start: { on: { CREATE: { to: "empty", label: "Create" } } },
      empty: {
        label: "Empty",
        on: { JOIN: { to: "waiting", effect: "seatHost", creates: "player", label: "Join" } },
      },
      waiting: {
        label: "Waiting for players",
        on: {
          // No `to`: stays waiting, with a player more.
          JOIN: { guard: "hasRoom", effect: "seatPlayer", creates: "player", label: "Join" },
          START: { to: "countdown", guard: ["isHost", "enoughPlayers", "everyoneReady"], effect: "startCountdown", label: "Start" },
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
          GO: { to: "in_progress", effect: "startMatch", sends: [{ machine: "player", event: "MATCH_STARTED" }], label: "Go" },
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
          PLAYER_LEFT: [
            { to: "finished", guard: "oneLeft", effect: "finish", sends: [{ machine: "player", event: "WON" }], label: "One left" },
            // Others are still playing: noted, nothing to do. It writes no
            // row (a step that changes nothing writes nothing), only history.
            // v3 refused the news instead, so every mid-game leave was a refusal.
            { label: "A player leaves" },
          ],
        },
      },
      finished: { label: "Finished" },
      abandoned: { label: "Abandoned" },
    },
  },
  {
    callers: { anyone: () => true },
    guards: {
      hasRoom: async (ctx, { id, row }) => (await inMatch(ctx.db, id)).length < row.maxPlayers,
      // Who's asking is the identity: its subject stands in for a player's ID.
      // A role can't say this: its check sees the row's fields, not its state.
      isHost: async (ctx, { state }) => (await ctx.auth.getUserIdentity())?.subject === state.host,
      enoughPlayers: async (ctx, { id, row }) => (await inMatch(ctx.db, id)).length >= row.minPlayers,
      everyoneReady: async (ctx, { id }) => (await inMatch(ctx.db, id)).every((item) => item.state.kind === "ready"),
      nobodyLeft: async (ctx, { id }) => (await inMatch(ctx.db, id)).length === 0,
      oneLeft: async (ctx, { id }) => (await playing(ctx.db, id)).length === 1,
    },
    // Each returns the whole state it enters, or the one it stays in.
    effects: {
      seatHost: async (_ctx, { id, event, create }) => ({
        kind: "waiting",
        host: await create(player, { matchId: id, name: event.name }, { type: "SEAT" }),
      }),
      seatPlayer: async (_ctx, { id, state, event, create }) => {
        await create(player, { matchId: id, name: event.name }, { type: "SEAT" });
        return state;
      },
      startCountdown: async (_ctx, { state }) => ({ kind: "countdown", host: state.host }),
      // From waiting (stays) and countdown (back to waiting). The payload
      // says who left; nobodyLeft ran first, so someone's still in.
      passHost: async (ctx, { id, state, event }) => ({
        kind: "waiting",
        host: state.host === event.player ? (await inMatch(ctx.db, id))[0]._id : state.host,
      }),
      startMatch: async () => ({ kind: "in_progress", startedAt: Date.now() }),
      // The last one standing.
      finish: async (ctx, { id }) => ({ kind: "finished", winner: (await playing(ctx.db, id))[0]._id, finishedAt: Date.now() }),
      abandon: async () => ({ kind: "abandoned", abandonedAt: Date.now() }),
    },
    links: {
      // Every ready player starts playing, once the match's row says so.
      "player.MATCH_STARTED": {
        to: async ({ db, id }) =>
          (
            await db
              .query("players")
              .withIndex("by_match_state", (q) => q.eq("matchId", id).eq("state.kind", "ready"))
              .take(100)
          ).map((item) => item._id),
      },
      // The winner is the finished state's own data: the step can't finish
      // without naming her, and the library tells her.
      "player.WON": { to: ({ next }) => next.winner },
    },
  },
);

/** Players still in the match (not left), in the order they joined. */
async function inMatch(db: DatabaseReader, matchId: Id<"matches">) {
  const rows = await db
    .query("players")
    .withIndex("by_match", (q) => q.eq("matchId", matchId))
    .take(100);
  return rows.filter((item) => item.state.kind !== "left");
}

async function playing(db: DatabaseReader, matchId: Id<"matches">) {
  return await db
    .query("players")
    .withIndex("by_match_state", (q) => q.eq("matchId", matchId).eq("state.kind", "playing"))
    .take(100);
}
