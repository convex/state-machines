import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { paginator } from "convex-helpers/server/pagination";
import { components } from "./_generated/api.js";
import { mutation, query } from "./_generated/server.js";
import schema, { entry, fact, failure, TIMER_WORKER } from "./schema.js";

const PRUNE_BATCH = 500;
// More than the loop lets fail on one timer before it stops scanning it, across a few timers.
const FAILURES_READ = 1_000;
const MINUTE = 60_000;
// 1, 5, 25 minutes, about 2 hours, then every 6 hours: a fix deployed meanwhile heals the row at its next try.
const backoff = (attempts: number) => Math.min(MINUTE * 5 ** (attempts - 1), 360 * MINUTE);
const failureKey = { machine: v.string(), subject: v.string(), state: v.string(), event: v.string() };
const failureRow = v.object(failure);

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

/** A timer's delivery threw: the first time, or once more. Its next try is after the backoff. */
export const timerFailed = mutation({
  args: { ...failureKey, dueAt: failure.dueAt, error: failure.error },
  returns: v.null(),
  handler: async (ctx, { machine, subject, state, event, dueAt, error }) => {
    const known = await ctx.db
      .query("failures")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject).eq("state", state).eq("event", event))
      .unique();
    const attempts = (known?.attempts ?? 0) + 1;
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

/** Every timer failing now, up to 1,000: what the loop skips, and an operator's list. */
export const failingTimers = query({
  args: {},
  returns: v.array(failureRow),
  handler: async (ctx) =>
    (await ctx.db.query("failures").take(FAILURES_READ)).map(({ machine, subject, state, event, dueAt, error, attempts, retryAt }) => ({ machine, subject, state, event, dueAt, error, attempts, retryAt })),
});

/**
 * Forgets the failures of a machine's timer in a state (or in any state, all
 * of a machine's state's, all of a machine's, or every one), so the loop tries
 * those rows at once. Clears up to 1,000 a call: `retried` is how many, and
 * `more` is true when others may match, so call again until it's false.
 */
export const retryTimers = mutation({
  args: { machine: v.optional(v.string()), state: v.optional(v.string()), event: v.optional(v.string()) },
  returns: v.object({ retried: v.number(), more: v.boolean() }),
  handler: async (ctx, { machine, state, event }) => {
    const rows =
      machine === undefined
        ? await ctx.db.query("failures").take(FAILURES_READ)
        : await ctx.db
            .query("failures")
            .withIndex("by_event", (q) => {
              const byMachine = q.eq("machine", machine);
              if (state === undefined) return byMachine;
              return event === undefined ? byMachine.eq("state", state) : byMachine.eq("state", state).eq("event", event);
            })
            .take(FAILURES_READ);
    const matching = rows.filter((row) => (state === undefined || row.state === state) && (event === undefined || row.event === event));
    for (const row of matching) await ctx.db.delete("failures", row._id);
    // `rows` hit the read limit, so rows past it may match too. With nothing cleared, calling again would read the same rows, so it stops.
    return { retried: matching.length, more: matching.length > 0 && rows.length === FAILURES_READ };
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
