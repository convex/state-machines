import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// A lobby that becomes a match. The match is the parent row and each player
// is a child row with a machine of its own.
export const matchPhase = v.union(
  // Created, nobody in yet. The first JOIN makes its player the host.
  v.object({ status: v.literal("empty") }),
  v.object({ status: v.literal("waiting"), host: v.id("players") }),
  // Everyone's ready and the host started it. Leaving cancels it.
  v.object({ status: v.literal("countdown"), host: v.id("players"), timer: machineTimer }),
  // Nobody hosts a running match.
  v.object({ status: v.literal("in_progress"), startedAt: v.number() }),
  // The last one standing won.
  v.object({ status: v.literal("finished"), winner: v.id("players"), finishedAt: v.number() }),
  // Everyone left before it started.
  v.object({ status: v.literal("abandoned"), abandonedAt: v.number() }),
);

export const playerSeat = v.union(
  v.object({ status: v.literal("joined") }),
  v.object({ status: v.literal("ready") }),
  v.object({ status: v.literal("playing") }),
  // The last one standing. A state of its own, so a winner can't LEAVE a
  // finished match (its match would refuse the news, and roll the leave back).
  v.object({ status: v.literal("won"), wonAt: v.number() }),
  v.object({ status: v.literal("left"), leftAt: v.number() }),
);
