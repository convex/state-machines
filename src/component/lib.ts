import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { paginator } from "convex-helpers/server/pagination";
import { components } from "./_generated/api.js";
import { mutation, query } from "./_generated/server.js";
import schema, { entry, fact, failure, TIMER_WORKER } from "./schema.js";

const PRUNE_BATCH = 500;
const MINUTE = 60_000;
// 1, 5, 25 minutes, about 2 hours, then every 6 hours: a fix deployed meanwhile heals the row at its next try.
const backoff = (attempts: number) => Math.min(MINUTE * 5 ** (attempts - 1), 360 * MINUTE);
const failureKey = { machine: v.string(), subject: v.string(), state: v.string(), event: v.string() };
const failureRow = v.object(failure);
const subjectKey = v.object({ machine: v.string(), subject: v.string() });

export const record = mutation({
  args: { facts: v.array(v.object(fact)) },
  returns: v.null(),
  handler: async (ctx, { facts }) => {
    for (const row of facts) await ctx.db.insert("history", row);
    return null;
  },
});

/** One row's history, oldest first by default. A component can't use db.paginate(), so it pages with convex-helpers' paginator. */
export const list = query({
  args: { machine: v.string(), subject: v.string(), order: v.optional(v.union(v.literal("asc"), v.literal("desc"))), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(entry),
  handler: async (ctx, { machine, subject, order = "asc", paginationOpts }) => {
    const result = await paginator(ctx.db, schema)
      .query("history")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
      .order(order)
      .paginate(paginationOpts);
    return { ...result, page: result.page.map(({ kind, event, from, to, by, reasons, _creationTime }) => ({ kind, event, from, to, by, reasons, at: _creationTime })) };
  },
});

/** Deletes up to 500 rows written before `before` (ms), oldest first. Run it until `more` is false. */
export const prune = mutation({
  args: { before: v.number() },
  returns: v.object({ deleted: v.number(), more: v.boolean() }),
  handler: async (ctx, { before }) => {
    // v.number() accepts NaN (`Date.parse` of a bad string), and Convex orders it above every number, so `lt` in the query below would match all history.
    if (Number.isNaN(before)) throw new Error("`before` is NaN: pass a time in ms.");
    const rows = await ctx.db
      .query("history")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", before))
      .take(PRUNE_BATCH);
    for (const row of rows) await ctx.db.delete("history", row._id);
    return { deleted: rows.length, more: rows.length === PRUNE_BATCH };
  },
});

/** Deletes up to `limit` (default 500) history and timer-failure rows across the given `(machine, subject)` pairs. Run until `more` is false. */
export const deleteSubjectHistory = mutation({
  args: { subjects: v.array(subjectKey), limit: v.optional(v.number()) },
  returns: v.object({ deletedHistory: v.number(), deletedFailures: v.number(), more: v.boolean() }),
  handler: async (ctx, { subjects, limit = PRUNE_BATCH }) => {
    if (!Number.isFinite(limit) || limit < 1) throw new Error("`limit` must be a finite number >= 1.");
    let remaining = Math.floor(limit);
    let deletedHistory = 0;
    let deletedFailures = 0;
    const byMachine = new Map<string, Set<string>>();
    for (const { machine, subject } of subjects) {
      let set = byMachine.get(machine);
      if (!set) byMachine.set(machine, (set = new Set()));
      set.add(subject);
    }
    for (const [machine, subjectSet] of byMachine) {
      for (const subject of subjectSet) {
        const historyRows = await ctx.db
          .query("history")
          .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
          .take(remaining + 1);
        const historyToDelete = Math.min(historyRows.length, remaining);
        for (let i = 0; i < historyToDelete; i++) await ctx.db.delete("history", historyRows[i]._id);
        deletedHistory += historyToDelete;
        remaining -= historyToDelete;
        if (historyRows.length > historyToDelete) return { deletedHistory, deletedFailures, more: true };

        const failureRows = await ctx.db
          .query("failures")
          .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
          .take(remaining + 1);
        const failuresToDelete = Math.min(failureRows.length, remaining);
        for (let i = 0; i < failuresToDelete; i++) await ctx.db.delete("failures", failureRows[i]._id);
        deletedFailures += failuresToDelete;
        remaining -= failuresToDelete;
        if (failureRows.length > failuresToDelete) return { deletedHistory, deletedFailures, more: true };
      }
    }
    return { deletedHistory, deletedFailures, more: false };
  },
});

/** A timer's delivery threw: the first time, or once more. Its next try is after the backoff. */
export const timerFailed = mutation({
  args: { ...failureKey, dueAt: failure.dueAt, error: failure.error },
  returns: v.null(),
  handler: async (ctx, { machine, subject, state, event, dueAt, error }) => {
    const known = await ctx.db
      .query("failures")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject).eq("state", state).eq("event", event))
      .unique();
    // A row whose deadline moved isn't the failure `known` recorded (see `failure.dueAt` in schema.ts), so its count starts over.
    const attempts = (known?.dueAt === dueAt ? known.attempts : 0) + 1;
    const row = { machine, subject, state, event, dueAt, error, attempts, retryAt: Date.now() + backoff(attempts) };
    if (known) await ctx.db.replace("failures", known._id, row);
    else await ctx.db.insert("failures", row);
    return null;
  },
});

/** A timer that failed got through, or its row moved on. */
export const timerResolved = mutation({
  args: failureKey,
  returns: v.null(),
  handler: async (ctx, { machine, subject, state, event }) => {
    const known = await ctx.db
      .query("failures")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject).eq("state", state).eq("event", event))
      .unique();
    if (known) await ctx.db.delete("failures", known._id);
    return null;
  },
});

/** The timers failing now, a page at a time: what the loop skips, and an operator's list. Read pages until `isDone`: a table with more rows than one read allows would otherwise lose the rest. */
export const failingTimers = query({
  args: { paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(failureRow),
  handler: async (ctx, { paginationOpts }) => {
    const result = await paginator(ctx.db, schema).query("failures").paginate(paginationOpts);
    return { ...result, page: result.page.map(({ machine, subject, state, event, dueAt, error, attempts, retryAt }) => ({ machine, subject, state, event, dueAt, error, attempts, retryAt })) };
  },
});

/**
 * Forgets the failures of a machine's timer in a state (or in any state, all
 * of a machine's state's, all of a machine's, or every one), so the loop tries
 * those rows at once. Returns the number cleared.
 */
export const retryTimers = mutation({
  args: { machine: v.optional(v.string()), state: v.optional(v.string()), event: v.optional(v.string()) },
  returns: v.number(),
  handler: async (ctx, { machine, state, event }) => {
    // Use the longest available prefix, then scan it once. A full page
    // of other events can precede the first match.
    const failures = ctx.db.query("failures").withIndex("by_event", (q) => {
      if (machine === undefined) return q;
      const byMachine = q.eq("machine", machine);
      if (state === undefined) return byMachine;
      return event === undefined ? byMachine.eq("state", state) : byMachine.eq("state", state).eq("event", event);
    });
    let retried = 0;
    for await (const row of failures) {
      if (state !== undefined && row.state !== state) continue;
      if (event !== undefined && row.event !== event) continue;
      await ctx.db.delete("failures", row._id);
      retried++;
    }
    return retried;
  },
});

/**
 * Wakes the timers' loop, this component's Batch Worker, registering it the
 * first time: the app's work query and worker mutation, as function handles
 * the app makes. A ping while the loop runs only reads.
 */
export const pingTimers = mutation({
  args: { work: v.string(), run: v.string() },
  returns: v.null(),
  handler: async (ctx, { work, run }) => {
    await ctx.runMutation(components.batchWorker.lib.ping, { name: TIMER_WORKER, workQuery: work, workerMutation: run });
    return null;
  },
});
