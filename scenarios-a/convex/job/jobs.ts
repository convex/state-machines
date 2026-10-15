import { v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { job } from "./job";

// The job queue's endpoints. Users enqueue and cancel. Workers are Convex
// actions (they call the model), so their endpoints are internal, and the
// machine agrees: a worker's events are server events, which a public
// mutation can't send.

export const enqueue = mutation({
  args: { prompt: v.string() },
  handler: async (ctx, { prompt }) => {
    const actor = await actorOf(ctx);
    return await job.create(ctx, { userId: actor.id, prompt, state: { kind: "queued", attempt: 1 } });
  },
});

export const cancel = mutation({
  args: { jobId: v.id("jobs") },
  handler: async (ctx, { jobId }) => await job.send(ctx, jobId, { type: "CANCEL" }),
});

// A worker takes the oldest queued job whose user has a free slot. The
// guard decides which: a user at the limit is skipped, not waited for.
export const claim = internalMutation({
  args: { workerId: v.string() },
  handler: async (ctx, { workerId }) => {
    const queued = await ctx.db
      .query("jobs")
      .withIndex("by_state", (q) => q.eq("state.kind", "queued"))
      .take(50);
    for (const row of queued) {
      if (row.state.kind !== "queued") continue;
      const result = await job.send(ctx, row._id, { type: "START", workerId });
      if (result.status === "done") return { jobId: row._id, prompt: row.prompt, attempt: row.state.attempt };
    }
    return null;
  },
});

export const heartbeat = internalMutation({
  args: { jobId: v.id("jobs"), attempt: v.number() },
  handler: async (ctx, { jobId, attempt }) => await job.send(ctx, jobId, { type: "HEARTBEAT", attempt }),
});

export const report = internalMutation({
  args: {
    jobId: v.id("jobs"),
    event: v.union(
      v.object({ type: v.literal("SUCCEEDED"), attempt: v.number(), output: v.string() }),
      v.object({ type: v.literal("FAILED"), attempt: v.number(), error: v.string() }),
    ),
  },
  handler: async (ctx, { jobId, event }) => await job.send(ctx, jobId, event),
});

// A user's jobs, newest first.
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const actor = await actorOf(ctx);
    const rows = await ctx.db
      .query("jobs")
      .withIndex("by_user_state", (q) => q.eq("userId", actor.id))
      .take(100);
    return rows.map((row) => ({ id: row._id, prompt: row.prompt, state: row.state }));
  },
});

export const nextSteps = query({
  args: { jobId: v.id("jobs") },
  handler: async (ctx, { jobId }) => await job.inspect(ctx, jobId),
});
