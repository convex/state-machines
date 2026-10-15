import { defineMachine } from "../machines";
import { match } from "./match";

// Scenario 7, the child. One player in one match: joined, ready, playing, and
// out (left, or won). Leaving tells the match, which passes the host on,
// cancels a countdown or ends the match (match.ts).
//
// MATCH_STARTED and WON come only from the match's links, so no caller can
// send them and they need no guards: v2's `matchStarted` and `isWinner`
// asked the match because anyone could.

export const player = defineMachine(
  {
    name: "player",
    table: "players",
    initial: "joined",
    events: {
      public: { READY: {}, LEAVE: {} },
      match: { MATCH_STARTED: {}, WON: {} },
    },
    groups: {
      inMatch: {
        label: "In the match",
        states: ["joined", "ready", "playing"],
        on: { LEAVE: { to: "left", effect: "leave", sends: "match.PLAYER_LEFT", label: "Leave" } },
      },
    },
    states: {
      joined: { label: "Joined", on: { READY: { to: "ready", label: "Ready" } } },
      ready: { label: "Ready", on: { MATCH_STARTED: { to: "playing", label: "Match starts" } } },
      playing: { label: "Playing", on: { WON: { to: "won", effect: "win", label: "Last one standing" } } },
      won: { label: "Won" },
      left: { label: "Left" },
    },
  },
  {
    effects: {
      leave: async (_ctx, { id, row, send }) => {
        send(match, row.matchId, { type: "PLAYER_LEFT", player: id });
        return { leftAt: Date.now() };
      },
      win: async () => ({ wonAt: Date.now() }),
    },
  },
);
