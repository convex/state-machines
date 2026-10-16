import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
import { defineMachines, timerArgs, type Machines } from "./lib/machine";
import { project } from "./project";
import schema from "./schema";
import { version } from "./version";

// Every machine, in one list. The app's builders (convex/functions.ts), the
// timer mutation below, the diagrams and the checks all take them from here,
// and it throws at load if a state field in the schema has no machine, if two
// machines share one, or if a link doesn't line up.
//
// Its type is written out because the timer mutation's reference is typed by
// this module's own exports: TypeScript can't infer a value from itself.
export const machines: Machines<typeof schema> = defineMachines(schema, [project, version], { timers: internal.machines.fire });

// Every machine's timers. One delivery each: if its step throws, the job
// shows as failed (overdueTimers and inspect say so), and the timer stays
// pending until an operator rearms it.
export const fire = internalMutation({ args: timerArgs, handler: machines.fire });

// For an operator:
//   npx convex run machines:overdueTimers
//   npx convex run machines:rearmTimer '{"machine":"version","id":"...","event":"TIMED_OUT"}'
//   npx convex run machines:pruneHistory '{"before":1767225600000}'   (until `more` is false, or from a cron)
export const overdueTimers = internalQuery({ args: { limit: v.optional(v.number()) }, handler: machines.overdueTimers });
export const rearmTimer = internalMutation({ args: { machine: v.string(), id: v.string(), event: v.string() }, handler: machines.rearmTimer });
export const pruneHistory = internalMutation({ args: { before: v.number() }, handler: machines.pruneHistory });
