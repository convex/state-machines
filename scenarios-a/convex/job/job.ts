import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import { signedInAs } from "../lib/auth";
import schema from "../schema";

// An AI generation job, on `jobs.state`. Its user enqueues and cancels it
// (the `owner` role). Workers outside Convex claim queued jobs (START), send
// heartbeats while they run, and report how it went: all server events, sent
// with send from the internal endpoints. A user has many jobs, and at
// most 3 running at once: a guard that counts the user's other running rows,
// in the same transaction as the step, so two claims at once can't both take
// the third slot.
//
// A heartbeat stays put and moves `deadline` on; the STALLED timer is at that
// field, so it moves too. When it fires, it chooses like any event: retry
// while there are retries left, or give up. The backoff's due time is
// `retryAt`, in the state's data.

export const MAX_RUNNING = 3;
export const HEARTBEAT_TIMEOUT_MS = 30_000;
/** Before runs 2, 3 and 4. A fourth failure is final. */
export const BACKOFF_MS = [1_000, 4_000, 16_000];
const MAX_RUNS = BACKOFF_MS.length + 1;
const STALLED = "The worker stopped sending heartbeats.";

// What v3's `live` group did: queued, running and retrying can be cancelled.
const cancellable = { CANCEL: { to: "cancelled", effect: "cancel" } } as const;

export const job = defineMachine(
  schema,
  {
    name: "job",
    table: "jobs",
    // No job-history reader: keep diagnostics, skip every heartbeat step.
    history: false,
    labels: {
      ENQUEUE: "Enqueue",
      CANCEL: "Cancel",
      START: "Claimed",
      HEARTBEAT: "Heartbeat",
      SUCCEEDED: "Succeeded",
      FAILED: "Failed",
      STALLED: "Stalled",
      RETRY_DUE: "Backoff over",
    },
    callers: { owner: "Only the job's owner can do that." },
    events: {
      owner: { ENQUEUE: {}, CANCEL: {} },
      // From workers. Every report names its run, so a worker that lost the
      // job can't move the next run.
      server: {
        START: { workerId: v.string() },
        HEARTBEAT: { attempt: v.number() },
        SUCCEEDED: { attempt: v.number(), output: v.string() },
        FAILED: { attempt: v.number(), error: v.string() },
      },
    },
    guards: {
      underLimit: `${MAX_RUNNING} of this user's jobs are already running.`,
      currentRun: "That report is from an earlier run of this job.",
      retriesLeft: "No retries left.",
    },

    states: {
      start: { on: { ENQUEUE: { to: "queued", effect: "enqueue" } } },
      queued: {
        label: "Queued",
        on: { START: { to: "running", guard: "underLimit", effect: "claim" }, ...cancellable },
      },
      running: {
        label: "Running",
        timers: { STALLED: { at: "deadline" } },
        on: {
          // Stays running, with a later deadline: the timer moves with it.
          HEARTBEAT: { guard: "currentRun", effect: "beat" },
          SUCCEEDED: { to: "succeeded", guard: "currentRun", effect: "succeed" },
          FAILED: [
            { to: "retrying", guard: ["currentRun", "retriesLeft"], effect: "backOff" },
            { to: "failed", guard: "currentRun", effect: "giveUp" },
          ],
          // No heartbeat: retried as if it had failed.
          STALLED: [
            { to: "retrying", guard: "retriesLeft", effect: "backOff" },
            { to: "failed", effect: "giveUp" },
          ],
          ...cancellable,
        },
      },
      retrying: {
        label: "Backing off",
        timers: { RETRY_DUE: { at: "retryAt" } },
        on: { RETRY_DUE: { to: "queued", effect: "requeue" }, ...cancellable },
      },
      succeeded: { label: "Succeeded" },
      failed: { label: "Failed" },
      cancelled: { label: "Cancelled" },
    },
  },
  {
    callers: { owner: signedInAs("userId") },
    guards: {
      underLimit: async (ctx, { row }) => {
        const running = await ctx.db
          .query("jobs")
          .withIndex("by_user_state", (q) => q.eq("userId", row.userId).eq("state.kind", "running"))
          .take(MAX_RUNNING);
        return running.length < MAX_RUNNING;
      },
      currentRun: (_ctx, { state, event }) => event.attempt === state.attempt,
      retriesLeft: (_ctx, { state }) => state.attempt < MAX_RUNS,
    },
    effects: {
      enqueue: async () => ({ kind: "queued", attempt: 1 }),
      claim: async (_ctx, { state, event }) => ({
        kind: "running",
        attempt: state.attempt,
        workerId: event.workerId,
        startedAt: Date.now(),
        deadline: Date.now() + HEARTBEAT_TIMEOUT_MS,
      }),
      // Staying put: the whole state, with the new deadline.
      beat: async (_ctx, { state }) => ({ ...state, deadline: Date.now() + HEARTBEAT_TIMEOUT_MS }),
      succeed: async (_ctx, { state, event }) => ({
        kind: "succeeded",
        attempt: state.attempt,
        output: event.output,
        finishedAt: Date.now(),
      }),
      backOff: async (_ctx, { state, event }) => ({
        kind: "retrying",
        attempt: state.attempt + 1,
        lastError: event.type === "FAILED" ? event.error : STALLED,
        retryAt: Date.now() + BACKOFF_MS[state.attempt - 1],
      }),
      giveUp: async (_ctx, { state, event }) => ({
        kind: "failed",
        attempts: state.attempt,
        error: event.type === "FAILED" ? event.error : STALLED,
        failedAt: Date.now(),
      }),
      requeue: async (_ctx, { state }) => ({ kind: "queued", attempt: state.attempt }),
      cancel: async () => ({ kind: "cancelled", cancelledAt: Date.now() }),
    },
  },
);
