import { v } from "convex/values";
import { mutation, query } from "./_generated/server";

// A subject's pending timers. The app schedules and cancels the jobs (they
// run the app's own timer mutation); this only remembers them.

const subject = { machine: v.string(), subject: v.string() };
const timer = v.object({
  event: v.string(),
  dueAt: v.number(),
  job: v.optional(v.string()),
  attempt: v.number(),
  error: v.optional(v.string()),
});

export const list = query({
  args: subject,
  returns: v.array(timer),
  handler: async (ctx, { machine, subject }) =>
    (
      await ctx.db
        .query("timers")
        .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
        .take(100)
    ).map(({ event, dueAt, job, attempt, error }) => ({ event, dueAt, job, attempt, error })),
});

/**
 * Removes the timers named in `remove` (every one, with "all") and any that
 * `add` replaces, then adds `add`. Returns what it removed, so the app can
 * cancel their jobs.
 */
export const sync = mutation({
  args: { ...subject, remove: v.union(v.literal("all"), v.array(v.string())), add: v.array(timer) },
  returns: v.array(timer),
  handler: async (ctx, { machine, subject, remove, add }) => {
    const rows = await ctx.db
      .query("timers")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
      .take(100);
    const removed = rows.filter(
      (row) => remove === "all" || remove.includes(row.event) || add.some((item) => item.event === row.event),
    );
    for (const row of removed) await ctx.db.delete(row._id);
    for (const item of add) await ctx.db.insert("timers", { machine, subject, ...item });
    return removed.map(({ event, dueAt, job, attempt, error }) => ({ event, dueAt, job, attempt, error }));
  },
});
