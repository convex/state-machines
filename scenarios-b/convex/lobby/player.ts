import { defineMachine } from "../../../convex/lib/machine";
import schema from "../schema";

// Scenario 7, the child. One player in one match: joined, ready, playing, and
// out (left, or won). Leaving tells the match, which passes the host on,
// cancels a countdown or ends the match (match.ts).
//
// SEAT, MATCH_STARTED and WON come only from the match, so no caller can
// send them and they need no guards. A player is born only by the match's
// JOIN step: SEAT is its start event, and only the match sends it.
//
// Ignore still isolates a downstream rollback refusal in v7. An active match
// must agree with the leave and its winner, so use rollback there. Only a finished or
// missing match is allowed to refuse the news without undoing the leave.
const leaving = { to: "left", effect: "leave" } as const;
const leave = [
  { ...leaving, guard: "matchActive", sends: [{ machine: "match", event: "PLAYER_LEFT", onRefused: "rollback" }] },
  { ...leaving, sends: [{ machine: "match", event: "PLAYER_LEFT", onRefused: "ignore" }] },
] as const;

export const player = defineMachine(
  schema,
  {
    name: "player",
    table: "players",
    callers: { anyone: "Anyone can." },
    events: {
      anyone: { READY: {}, LEAVE: {} },
      match: { SEAT: {}, MATCH_STARTED: {}, WON: {} },
    },
    guards: { matchActive: "The match has ended or been removed." },
    states: {
      start: { on: { SEAT: { to: "joined" } } },
      joined: { on: { READY: { to: "ready" }, LEAVE: leave } },
      ready: { on: { MATCH_STARTED: { to: "playing" }, LEAVE: leave } },
      playing: { on: { WON: { to: "won", effect: "win" }, LEAVE: leave } },
      won: {},
      left: {},
    },
  },
  {
    callers: { anyone: () => true },
    guards: {
      matchActive: async (ctx, { row }) => {
        const parent = await ctx.db.get("matches", row.matchId);
        return parent !== null && parent.state.kind !== "finished" && parent.state.kind !== "abandoned";
      },
    },
    effects: {
      leave: async () => ({ kind: "left", leftAt: Date.now() }),
      win: async () => ({ kind: "won", wonAt: Date.now() }),
    },
    links: {
      "match.PLAYER_LEFT": ({ row }) => row.matchId,
    },
  },
);
