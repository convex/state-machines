import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { internalMutation, mutation, type MutationCtx } from "../functions";
import { actorOf } from "../lib/auth";
import { align } from "../lib/dueAt";
import { job } from "./job";

// The job queue's endpoints. Users enqueue and cancel. Workers are Convex
// actions (they call the model), so their endpoints are internal: a client
// can't claim a job or report one finished. Every send that can enter
// `retrying` has to align its timer after (lib/dueAt.ts), so they all go
// through `step`.

type JobEvent = Parameters<typeof job.send>[2];
async function step(ctx: MutationCtx, jobId: Id<"jobs">, event: JobEvent, actor?: { id: string }) {
  const result = await job.send(ctx, jobId, event, { actor });
  await align(ctx, { machine: job.id, id: jobId }, result);
  return result;
}

export const enqueue = mutation({
  args: { prompt: v.string() },
  handler: async (ctx, { prompt }) => {
    const actor = await actorOf(ctx);
    return await job.create(ctx, { userId: actor.id, prompt }, { attempt: 1 });
  },
});

export const cancel = mutation({
  args: { jobId: v.id("jobs") },
  handler: async (ctx, { jobId }) => await step(ctx, jobId, { type: "CANCEL" }, await actorOf(ctx)),
});

// A worker takes the oldest queued job whose user has a free slot. The
// guard decides which: a user at the limit is skipped, not waited for.
export const claim = internalMutation({
  args: { workerId: v.string() },
  handler: async (ctx, { workerId }) => {
    const queued = await ctx.db
      .query("jobs")
      .withIndex("by_run", (q) => q.eq("run.status", "queued"))
      .take(50);
    for (const row of queued) {
      if (row.run.status !== "queued") continue;
      const result = await step(ctx, row._id, { type: "START", workerId });
      if (result.status === "transitioned")
        return { jobId: row._id, prompt: row.prompt, attempt: row.run.attempt };
    }
    return null;
  },
});

export const heartbeat = internalMutation({
  args: { jobId: v.id("jobs"), attempt: v.number() },
  handler: async (ctx, { jobId, attempt }) => await step(ctx, jobId, { type: "HEARTBEAT", attempt }),
});

export const report = internalMutation({
  args: {
    jobId: v.id("jobs"),
    event: v.union(
      v.object({ type: v.literal("SUCCEEDED"), attempt: v.number(), output: v.string() }),
      v.object({ type: v.literal("FAILED"), attempt: v.number(), error: v.string() }),
    ),
  },
  handler: async (ctx, { jobId, event }) => await step(ctx, jobId, event),
});

// Scheduled by `stall`: retry or give up.
export const recover = internalMutation({
  args: { jobId: v.id("jobs") },
  handler: async (ctx, { jobId }) => await step(ctx, jobId, { type: "RECOVER" }),
});

// A user's jobs, newest first, with what each can do next.
export const mine = query({
  args: {},
  handler: async (ctx) => {
    const actor = await actorOf(ctx);
    const rows = await ctx.db
      .query("jobs")
      .withIndex("by_user_run", (q) => q.eq("userId", actor.id))
      .take(100);
    return rows.map((row) => ({ id: row._id, prompt: row.prompt, run: row.run }));
  },
});

export const nextSteps = query({
  args: { jobId: v.id("jobs") },
  handler: async (ctx, { jobId }) => await job.inspect(ctx, jobId, { actor: await actorOf(ctx) }),
});
