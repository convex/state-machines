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
// The match can refuse PLAYER_LEFT only when it's over or gone, and the
// player has left either way, so the link says `onRefused: "ignore"`: rollback
// would undo the leave, and a player stuck `playing` in a
// finished match could never leave (v2's wedge).

const leave = {
  to: "left",
  effect: "leave",
  sends: [{ machine: "match", event: "PLAYER_LEFT", onRefused: "ignore" }],
} as const;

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
    labels: { SEAT: "Seated", READY: "Ready", LEAVE: "Leave", MATCH_STARTED: "Match starts", WON: "Last one standing" },
    states: {
      start: { on: { SEAT: { to: "joined" } } },
      joined: { label: "Joined", on: { READY: { to: "ready" }, LEAVE: leave } },
      ready: { label: "Ready", on: { MATCH_STARTED: { to: "playing" }, LEAVE: leave } },
      playing: { label: "Playing", on: { WON: { to: "won", effect: "win" }, LEAVE: leave } },
      won: { label: "Won" },
      left: { label: "Left" },
    },
  },
  {
    callers: { anyone: () => true },
    effects: {
      leave: async () => ({ kind: "left", leftAt: Date.now() }),
      win: async () => ({ kind: "won", wonAt: Date.now() }),
    },
    links: {
      "match.PLAYER_LEFT": { targets: ({ row }) => row.matchId },
    },
  },
);
