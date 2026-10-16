import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation } from "./_generated/server";
import { defineMachines, deliveryArgs, type Machines } from "./lib/machine";
import { project } from "./project";
import schema from "./schema";
import { version } from "./version";

// Every machine, in one list, and the app's two builders, made from Convex's
// raw ones (functions.ts re-exports them). The delivery mutation below, the
// diagrams and the checks take them from here too, and it throws at load if
// a state field in the schema has no machine, if two machines share one, or
// if a link doesn't line up.
//
// Its type is written out because the delivery mutation's reference is typed
// by this module's own exports: TypeScript can't infer a value from itself.
export const machines: Machines<typeof schema> = defineMachines(schema, [project, version], { mutation, internalMutation, deliver: internal.machines.deliver });

// Timers' events, at their due time: one delivery each, so if its step
// throws, the job shows as failed (overdueTimers says so) and the timer
// stays pending until an operator rearms it. And each `ignore` link's event,
// which its sender runs with ctx.runMutation, so its writes are a
// sub-transaction the sender's step outlives when the receiver refuses.
export const deliver = machines.internalMutation({ args: deliveryArgs, handler: machines.deliver });

// For an operator:
//   npx convex run machines:overdueTimers
//   npx convex run machines:rearmTimer '{"machine":"version","id":"...","event":"TIMED_OUT"}'
//   npx convex run machines:pruneHistory '{"before":1767225600000}'   (until `more` is false, or from a cron)
export const overdueTimers = machines.internalMutation({ args: { limit: v.optional(v.number()) }, handler: machines.overdueTimers });
export const rearmTimer = machines.internalMutation({ args: { machine: v.string(), id: v.string(), event: v.string() }, handler: machines.rearmTimer });
export const pruneHistory = machines.internalMutation({ args: { before: v.number() }, handler: machines.pruneHistory });

// For the cron in crons.ts: throws while a timer's delivery has failed, so a
// failed timer shows in the logs without an operator asking. Fixed, rearmTimer delivers it.
export const failedTimers = machines.internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const failed = (await machines.overdueTimers(ctx, {})).filter((timer) => timer.jobState === "failed");
    if (failed.length) throw new Error(`Failed timers, to rearm once fixed: ${failed.map(({ machine, event, id }) => `${machine} ${event} on ${id}`).join(", ")}.`);
    return null;
  },
});
