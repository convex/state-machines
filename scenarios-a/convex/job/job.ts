import { v } from "convex/values";
import { internal } from "../_generated/api";
import { dueAt } from "../lib/dueAt";
import { oneOf } from "../lib/oneOf";
import { defineMachine } from "../machines";

// An AI generation job, on `jobs.run`. Workers outside Convex claim queued
// jobs (START), send heartbeats while they run, and report how it went. A
// user has many jobs, and at most 3 running at once: a guard that counts the
// user's other running rows, in the same transaction as the step, so two
// claims at once can't both take the third slot.
//
// Three workarounds:
// - A timer has one target, and a heartbeat timeout has two outcomes (retry,
//   or give up when the retries are spent). So the timeout goes to `stalled`,
//   whose effect schedules RECOVER, and RECOVER's guarded transitions decide.
// - The backoff grows (1, 4, 16 s), and the library arms `retrying`'s timer
//   at a fixed `ms`. `retrying` keeps `retryAt` in its data, and lib/dueAt.ts
//   moves the timer there after the step.
// - Guarded alternatives for one event are written with lib/oneOf.ts,
//   because the library's type check rejects a plain list.

export const MAX_RUNNING = 3;
export const HEARTBEAT_TIMEOUT_MS = 30_000;
/** Before runs 2, 3 and 4. A fourth failure is final. */
export const BACKOFF_MS = [1_000, 4_000, 16_000];
const MAX_RUNS = BACKOFF_MS.length + 1;
const STALLED = "The worker stopped sending heartbeats.";

export const job = defineMachine({
  id: "job",
  name: "AI generation job",
  description: "Queued, run by a worker that sends heartbeats, retried with backoff.",
  table: "jobs",
  field: "run",
  initial: "queued",

  events: {
    // From workers. Every report names its run, so a worker that lost the
    // job can't move the next run.
    START: { workerId: v.string() },
    HEARTBEAT: { attempt: v.number() },
    SUCCEEDED: { attempt: v.number(), output: v.string() },
    FAILED: { attempt: v.number(), error: v.string() },
    // From the job's own follow-up (`stall` schedules it). There's no way to
    // say only this machine may send it, so it's a caller event.
    RECOVER: {},
    // From the user.
    CANCEL: {},
  },

  guards: {
    underLimit: { description: `${MAX_RUNNING} of this user's jobs are already running.` },
    currentRun: { description: "That report is from an earlier run of this job.", needsPayload: true },
    retriesLeft: { description: "No retries left." },
    isOwner: { description: "Only the job's owner can cancel it." },
  },
  effects: {
    start: { returns: "running", description: "Notes the worker. The heartbeat timeout starts." },
    beat: { returns: "running", description: "The worker is alive. The timeout starts again." },
    succeed: { returns: "succeeded", description: "Keeps the output." },
    backOff: { returns: "retrying", description: "Waits 1, 4 or 16 seconds before the next run." },
    giveUp: { returns: "failed", description: "Keeps the last error." },
    stall: { returns: "stalled", description: "Schedules RECOVER, which decides." },
    requeue: { returns: "queued", description: "Back in the queue for the next run." },
    cancel: { returns: "cancelled", description: "Notes when." },
  },

  groups: {
    live: {
      label: "Not finished",
      states: ["queued", "running", "stalled", "retrying"],
      on: { CANCEL: { to: "cancelled", guard: "isOwner", effect: "cancel", label: "Cancel" } },
    },
  },

  states: {
    queued: {
      label: "Queued",
      on: { START: { to: "running", guard: "underLimit", effect: "start", label: "Claimed" } },
    },
    running: {
      label: "Running",
      after: { ms: HEARTBEAT_TIMEOUT_MS, to: "stalled", effect: "stall", label: "No heartbeat" },
      on: {
        // Re-entering `running` arms the timeout again: a cancel and a
        // schedule per heartbeat.
        HEARTBEAT: { to: "running", guard: "currentRun", effect: "beat", label: "Heartbeat" },
        SUCCEEDED: { to: "succeeded", guard: "currentRun", effect: "succeed", label: "Succeeded" },
        FAILED: oneOf(
          { to: "retrying", guard: ["currentRun", "retriesLeft"], effect: "backOff", label: "Failed" },
          { to: "failed", guard: "currentRun", effect: "giveUp", label: "Failed, none left" },
        ),
      },
    },
    stalled: {
      label: "Stalled",
      on: {
        RECOVER: oneOf(
          { to: "retrying", guard: "retriesLeft", effect: "backOff", label: "Retry" },
          { to: "failed", effect: "giveUp", label: "Give up" },
        ),
      },
    },
    retrying: {
      label: "Backing off",
      // Really due at `retryAt` (lib/dueAt.ts). `ms` is only where the
      // library arms it first.
      after: { ms: BACKOFF_MS[0], to: "queued", effect: "requeue", label: "Backoff over" },
    },
    succeeded: { label: "Succeeded", final: true },
    failed: { label: "Failed", final: true },
    cancelled: { label: "Cancelled", final: true },
  },
}).implement({
  guards: {
    underLimit: async (ctx, { row }) => {
      const running = await ctx.db
        .query("jobs")
        .withIndex("by_user_run", (q) => q.eq("userId", row.userId).eq("run.status", "running"))
        .take(MAX_RUNNING);
      return running.length < MAX_RUNNING;
    },
    currentRun: (_ctx, { state, event }) => event.attempt === state.attempt,
    retriesLeft: (_ctx, { state }) => state.attempt < MAX_RUNS,
    isOwner: (_ctx, { row, actor }) => actor?.id === row.userId,
  },
  effects: {
    start: async (_ctx, { state, event }) => ({
      attempt: state.attempt,
      workerId: event.workerId,
      startedAt: Date.now(),
    }),
    beat: async (_ctx, { state }) => ({
      attempt: state.attempt,
      workerId: state.workerId,
      startedAt: state.startedAt,
    }),
    succeed: async (_ctx, { state, event }) => ({
      attempt: state.attempt,
      output: event.output,
      finishedAt: Date.now(),
    }),
    backOff: async (_ctx, { state, event }) => ({
      attempt: state.attempt + 1,
      lastError: event.type === "FAILED" ? event.error : STALLED,
      retryAt: Date.now() + BACKOFF_MS[state.attempt - 1],
    }),
    giveUp: async (_ctx, { state, event }) => ({
      attempts: state.attempt,
      error: event.type === "FAILED" ? event.error : STALLED,
      failedAt: Date.now(),
    }),
    stall: async (ctx, { id, state }) => {
      await ctx.scheduler.runAfter(0, internal.job.jobs.recover, { jobId: id });
      return { attempt: state.attempt };
    },
    requeue: async (_ctx, { state }) => ({ attempt: state.attempt }),
    cancel: async () => ({ cancelledAt: Date.now() }),
  },
});

dueAt(job, { retrying: "retryAt" });
