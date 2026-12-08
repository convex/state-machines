import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation } from "./_generated/server";
import { defineMachines, deliveryArgs, type Machines } from "@convex-dev/state-machines";
import { project } from "./project";
import schema from "./schema";
import { version } from "./version";

// Every machine, in one list, and the app's builders, made from Convex's
// raw ones (functions.ts re-exports them). The delivery mutation below, the
// diagrams and the checks take them from here too, and it throws at load if
// a state field in the schema has no machine, if two machines share one, or
// if a link doesn't line up.
//
// Its type is written out because the delivery mutation's reference is typed
// by this module's own exports: TypeScript can't infer a value from itself.
export const machines: Machines<typeof schema> = defineMachines(schema, [project, version], {
  ...{ mutation, internalMutation, internalQuery },
  deliver: internal.machines.deliver,
  component: components.stateMachines,
});

// Timers' events, at their due time: one delivery each, so if its step
// throws, the job shows as failed (failedTimers lists it) and the timer
// stays pending until an operator rearms it. And each `ignore` link's event,
// which its sender runs with ctx.runMutation, so its writes are a
// sub-transaction the sender's step outlives when the receiver refuses.
export const deliver = machines.internalMutation({ args: deliveryArgs, handler: machines.deliver });

// For an operator, or a page that watches failedTimers live (it's a query):
//   npx convex run machines:failedTimers '{"paginationOpts":{"numItems":100,"cursor":null}}'   (the next page: its continueCursor, until isDone)
//   npx convex run machines:rearmTimer '{"machine":"version","id":"...","event":"TIMED_OUT"}'
//   npx convex run machines:pruneHistory '{"before":1767225600000}'   (until `more` is false, or from a cron)
export const failedTimers = machines.internalQuery({ args: { paginationOpts: paginationOptsValidator }, handler: machines.failedTimers });
export const rearmTimer = machines.internalMutation({ args: { machine: v.string(), id: v.string(), event: v.string() }, handler: machines.rearmTimer });
export const pruneHistory = machines.internalMutation({ args: { before: v.number() }, handler: machines.pruneHistory });

// For the cron in crons.ts: throws while a timer's delivery has failed, so a
// failed timer shows in the logs without an operator asking. Fixed, rearmTimer
// delivers it. machines.failedTimers reads one page of Convex's scheduled
// functions per call, so while `isDone` is false this schedules itself with
// `continueCursor` to check the next page.
export const checkTimers = machines.internalMutation({
  args: { cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { cursor = null }) => {
    const { page, isDone, continueCursor } = await machines.failedTimers(ctx, { paginationOpts: { numItems: 100, cursor } });
    if (page.length) throw new Error(`Failed timers, to rearm once fixed: ${page.map(({ machine, event, id }) => `${machine} ${event} on ${id}`).join(", ")}.`);
    if (!isDone) await ctx.scheduler.runAfter(0, internal.machines.checkTimers, { cursor: continueCursor });
    return null;
  },
});
