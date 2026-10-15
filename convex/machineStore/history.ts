import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { paginator } from "convex-helpers/server/pagination";
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import schema from "./schema";

// Each machine's steps. The library calls `receipt` and `record` from inside
// the app's mutation, so they commit or roll back with the step.

const subject = { machine: v.string(), subject: v.string() };
const { seq: _seq, ...stepFields } = schema.tables.history.validator.fields;
void _seq;

/** The step a request ID was first used for, so a retry can return it instead of running again. */
export const receipt = query({
  args: { ...subject, requestId: v.string() },
  returns: v.union(v.object({ from: v.string(), to: v.string(), payloadHash: v.optional(v.string()) }), v.null()),
  handler: async (ctx, { machine, subject, requestId }) => {
    const row = await ctx.db
      .query("history")
      .withIndex("by_request", (q) => q.eq("machine", machine).eq("subject", subject).eq("requestId", requestId))
      .first();
    return row && { from: row.from, to: row.to, payloadHash: row.payloadHash };
  },
});

/** One step. With `keep`, the subject's oldest row beyond `keep` goes, and its receipt with it. */
export const record = mutation({
  args: { ...stepFields, keep: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { keep, ...step }) => {
    const bySubject = () =>
      ctx.db.query("history").withIndex("by_subject", (q) => q.eq("machine", step.machine).eq("subject", step.subject));
    const last = await bySubject().order("desc").first();
    const seq = (last?.seq ?? 0) + 1;
    await ctx.db.insert("history", { ...step, seq });
    if (keep !== undefined) {
      const old = await ctx.db
        .query("history")
        .withIndex("by_subject", (q) =>
          q.eq("machine", step.machine).eq("subject", step.subject).eq("seq", seq - keep),
        )
        .first();
      if (old) await ctx.db.delete(old._id);
    }
    return null;
  },
});

/** Newest first. Components can't use `.paginate()`, so this pages with convex-helpers. */
export const list = query({
  args: { ...subject, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(
    schema.tables.history.validator.extend({ _id: v.id("history"), _creationTime: v.number() }),
  ),
  handler: async (ctx, { machine, subject, paginationOpts }) =>
    await paginator(ctx.db, schema)
      .query("history")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
      .order("desc")
      .paginate(paginationOpts),
});

/** Deletes up to 1,000 of a subject's rows, for a row that's being removed. */
export const forget = mutation({
  args: subject,
  returns: v.null(),
  handler: async (ctx, { machine, subject }) => {
    const rows = await ctx.db
      .query("history")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
      .take(1_000);
    for (const row of rows) await ctx.db.delete(row._id);
    return null;
  },
});
