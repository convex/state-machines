import { v } from "convex/values";

// An AI generation job. Workers outside Convex claim queued jobs, send
// heartbeats while they run, and report how it went. `attempt` is the run's
// number, and every worker report carries it, so a worker that lost its job
// (it went quiet and the job moved on) can't touch the next run.

export const jobState = v.union(
  // `attempt` is the run that will start: 1, or the next one after a retry.
  v.object({ kind: v.literal("queued"), attempt: v.number() }),
  // `deadline` is when it stalls without a heartbeat: each heartbeat moves
  // it on, and the timer at that field moves with it.
  v.object({
    kind: v.literal("running"),
    attempt: v.number(),
    workerId: v.string(),
    startedAt: v.number(),
    deadline: v.number(),
  }),
  // Backing off before run `attempt` until `retryAt`: 1, 4, then 16 seconds.
  v.object({
    kind: v.literal("retrying"),
    attempt: v.number(),
    lastError: v.string(),
    retryAt: v.number(),
  }),
  v.object({
    kind: v.literal("succeeded"),
    attempt: v.number(),
    output: v.string(),
    finishedAt: v.number(),
  }),
  v.object({
    kind: v.literal("failed"),
    attempts: v.number(),
    error: v.string(),
    failedAt: v.number(),
  }),
  v.object({ kind: v.literal("cancelled"), cancelledAt: v.number() }),
);
