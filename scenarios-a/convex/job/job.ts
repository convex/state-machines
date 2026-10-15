import { v } from "convex/values";
import { identityOf } from "../lib/auth";
import { defineMachine } from "../machines";

// An AI generation job, on `jobs.state`. Workers outside Convex claim queued
// jobs (START), send heartbeats while they run, and report how it went: all
// server events, so only the internal endpoints can send them. A user has
// many jobs, and at most 3 running at once: a guard that counts the user's
// other running rows, in the same transaction as the step, so two claims at
// once can't both take the third slot.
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

export const job = defineMachine(
  {
    name: "job",
    table: "jobs",
    initial: "queued",
    events: {
      // From the user.
      public: { CANCEL: {} },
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
      isOwner: "Only the job's owner can cancel it.",
    },

    groups: {
      live: {
        label: "Not finished",
        states: ["queued", "running", "retrying"],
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
        timers: { STALLED: { at: "deadline" } },
        on: {
          // Stays running, with a later deadline: the timer moves with it.
          HEARTBEAT: { guard: "currentRun", effect: "beat", label: "Heartbeat" },
          SUCCEEDED: { to: "succeeded", guard: "currentRun", effect: "succeed", label: "Succeeded" },
          FAILED: [
            { to: "retrying", guard: ["currentRun", "retriesLeft"], effect: "backOff", label: "Failed" },
            { to: "failed", guard: "currentRun", effect: "giveUp", label: "Failed, none left" },
          ],
          // No heartbeat: retried as if it had failed.
          STALLED: [
            { to: "retrying", guard: "retriesLeft", effect: "backOff", label: "Stalled" },
            { to: "failed", effect: "giveUp", label: "Stalled, none left" },
          ],
        },
      },
      retrying: {
        label: "Backing off",
        timers: { RETRY_DUE: { at: "retryAt" } },
        on: { RETRY_DUE: { to: "queued", effect: "requeue", label: "Backoff over" } },
      },
      succeeded: { label: "Succeeded" },
      failed: { label: "Failed" },
      cancelled: { label: "Cancelled" },
    },
  },
  {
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
      isOwner: async (ctx, { row }) => (await identityOf(ctx))?.id === row.userId,
    },
    effects: {
      start: async (_ctx, { state, event }) => ({
        attempt: state.attempt,
        workerId: event.workerId,
        startedAt: Date.now(),
        deadline: Date.now() + HEARTBEAT_TIMEOUT_MS,
      }),
      // Staying put: only what changes.
      beat: async () => ({ deadline: Date.now() + HEARTBEAT_TIMEOUT_MS }),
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
      requeue: async (_ctx, { state }) => ({ attempt: state.attempt }),
      cancel: async () => ({ cancelledAt: Date.now() }),
    },
  },
);
