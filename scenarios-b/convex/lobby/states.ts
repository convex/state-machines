import { v } from "convex/values";

// A lobby that becomes a match. The match is the parent row and each player
// is a child row with a machine of their own. The countdown's timer is the
// match machine's (match.ts), in the library's machineTimers table.
export const matchState = v.union(
  // Created, nobody in yet. It lives for one mutation: a start transition
  // can't create rows, so the host's player is created by the JOIN after it.
  v.object({ kind: v.literal("empty") }),
  v.object({ kind: v.literal("waiting"), host: v.id("players") }),
  // Everyone's ready and the host started it. Leaving cancels it.
  v.object({ kind: v.literal("countdown"), host: v.id("players") }),
  // Nobody hosts a running match.
  v.object({ kind: v.literal("in_progress"), startedAt: v.number() }),
  // The last one standing won.
  v.object({ kind: v.literal("finished"), winner: v.id("players"), finishedAt: v.number() }),
  // Everyone left before it started.
  v.object({ kind: v.literal("abandoned"), abandonedAt: v.number() }),
);

export const playerState = v.union(
  v.object({ kind: v.literal("joined") }),
  v.object({ kind: v.literal("ready") }),
  v.object({ kind: v.literal("playing") }),
  // The last one standing, told by the match in the step that finished it.
  v.object({ kind: v.literal("won"), wonAt: v.number() }),
  v.object({ kind: v.literal("left"), leftAt: v.number() }),
);
