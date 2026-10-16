import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { defineMachines, timerArgs } from "./lib/machine";
import { project } from "./project";
import schema from "./schema";
import { version } from "./version";

// Every machine, in one list. The write guard (convex/functions.ts), the
// timer mutation below, the diagrams and the checks all take them from here,
// and it throws at load if a state field in the schema has no machine, if two
// machines share one, or if a link doesn't line up.
export const machines = defineMachines(schema, [project, version], { timers: "machines:fire" });

// Every machine's timers. One delivery each: if its step throws, the job
// shows as failed (inspect says so), and the timer stays pending until an
// operator rearms it.
export const fire = internalMutation({ args: timerArgs, handler: machines.fire });

// For an operator: `npx convex run machines:rearmTimer '{"machine":"version","id":"...","event":"TIMED_OUT"}'`.
export const rearmTimer = internalMutation({
  args: { machine: v.string(), id: v.string(), event: v.string() },
  handler: machines.rearmTimer,
});
