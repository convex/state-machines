import { defineMachine } from "../machines";

// Scenario 7, the child. One player in one match: joined, ready, playing, and
// out (left, or won). Leaving tells the match, which passes the host on,
// cancels a countdown or ends the match (match.ts).
//
// MATCH_STARTED and WON come from the match, but not as declared links: the
// match would have to send to every ready player, or to the winner its own
// step just chose, and a `sends` can only name an ID already on its row. The
// match's follow-ups send them as caller events, and the guards here check
// the match agrees, so nobody else can send them early.

const toMatch = { machine: "match", event: "PLAYER_LEFT", to: "matchId" } as const;

export const player = defineMachine({
  id: "player",
  name: "A player",
  description: "One player in one match.",
  table: "players",
  field: "seat",
  initial: "joined",

  events: { READY: {}, LEAVE: {}, MATCH_STARTED: {}, WON: {} },

  guards: {
    matchStarted: { description: "The match hasn't started." },
    isWinner: { description: "The match isn't over, or someone else won it." },
  },

  effects: {
    leave: { returns: "left", description: "Notes when." },
    win: { returns: "won", description: "Notes when." },
  },

  groups: {
    inMatch: {
      label: "In the match",
      states: ["joined", "ready", "playing"],
      on: { LEAVE: { to: "left", effect: "leave", sends: toMatch, label: "Leave" } },
    },
  },

  states: {
    joined: { label: "Joined", on: { READY: { to: "ready", label: "Ready" } } },
    ready: {
      label: "Ready",
      on: { MATCH_STARTED: { to: "playing", guard: "matchStarted", label: "Match starts" } },
    },
    playing: {
      label: "Playing",
      on: { WON: { to: "won", guard: "isWinner", effect: "win", label: "Last one standing" } },
    },
    won: { label: "Won", final: true },
    left: { label: "Left", final: true },
  },
}).implement({
  guards: {
    matchStarted: async (ctx, { row }) =>
      (await ctx.db.get("matches", row.matchId))!.phase.status === "in_progress",
    isWinner: async (ctx, { row }) => {
      const phase = (await ctx.db.get("matches", row.matchId))!.phase;
      return phase.status === "finished" && phase.winner === row._id;
    },
  },
  effects: {
    leave: async () => ({ leftAt: Date.now() }),
    win: async () => ({ wonAt: Date.now() }),
  },
});
