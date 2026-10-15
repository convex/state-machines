import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// An AI generation job. Workers outside Convex claim queued jobs, send
// heartbeats while they run, and report how it went. `attempt` is the run's
// number, and every worker report carries it, so a worker that lost its job
// (it went quiet and the job moved on) can't touch the next run.

export const jobRun = v.union(
  // `attempt` is the run that will start: 1, or the next one after a retry.
  v.object({ status: v.literal("queued"), attempt: v.number() }),
  // The timer is the heartbeat timeout. Each heartbeat re-enters `running`,
  // which arms it again.
  v.object({
    status: v.literal("running"),
    attempt: v.number(),
    workerId: v.string(),
    startedAt: v.number(),
    timer: machineTimer,
  }),
  // The worker went quiet. A follow-up step decides: retry or give up.
  v.object({ status: v.literal("stalled"), attempt: v.number() }),
  // Backing off before run `attempt`: 1, 4, then 16 seconds.
  v.object({
    status: v.literal("retrying"),
    attempt: v.number(),
    lastError: v.string(),
    retryAt: v.number(),
    timer: machineTimer,
  }),
  v.object({
    status: v.literal("succeeded"),
    attempt: v.number(),
    output: v.string(),
    finishedAt: v.number(),
  }),
  v.object({
    status: v.literal("failed"),
    attempts: v.number(),
    error: v.string(),
    failedAt: v.number(),
  }),
  v.object({ status: v.literal("cancelled"), cancelledAt: v.number() }),
);
