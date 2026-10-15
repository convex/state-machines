import type { Id } from "../_generated/dataModel";
import type { ServerMark } from "../../../convex/lib/machine";
import { defineMachine, type MutationCtx } from "../machines";
import { job } from "./job";

// Compile-time checks for scenario 5. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's public mutation ctx
declare const serverCtx: MutationCtx & ServerMark; // its internalMutation's
declare const jobId: Id<"jobs">;

export async function writes() {
  await ctx.db.patch("jobs", jobId, { prompt: "a dog" }); // app data
  // @ts-expect-error requeueing by hand: the run belongs to its machine
  await ctx.db.patch("jobs", jobId, { state: { kind: "queued", attempt: 2 } });
  // @ts-expect-error jobs are created by job.create(), in `queued`
  await ctx.db.insert("jobs", { userId: "ana", prompt: "a cat", state: { kind: "queued", attempt: 1 } });
}

export async function creating() {
  await job.create(ctx, { userId: "ana", prompt: "a cat", state: { kind: "queued", attempt: 1 } });
  await job.create(ctx, {
    userId: "ana",
    prompt: "a cat",
    // @ts-expect-error create starts a job queued, so it can't be handed a worker
    state: { kind: "running", attempt: 1, workerId: "w1", startedAt: 1, deadline: 1 },
  });
}

export async function senders() {
  await job.send(ctx, jobId, { type: "CANCEL" });
  await job.send(serverCtx, jobId, { type: "HEARTBEAT", attempt: 1 });
  // @ts-expect-error a worker's report is a server event: a public mutation can't send it
  await job.send(ctx, jobId, { type: "SUCCEEDED", attempt: 1, output: "x" });
  // @ts-expect-error a timer's event comes from its timer
  await job.send(serverCtx, jobId, { type: "STALLED" });
}

// v2's bug, which needed lib/oneOf.ts: a list of guarded alternatives didn't
// compile, even with one item. It does now, and a mistake is reported on
// the item that has it.
const probe = { name: "jobProbe", table: "jobs", initial: "queued", events: { public: { CANCEL: {} } } } as const;
const ends = { running: {}, retrying: {}, succeeded: {}, failed: {} } as const;
defineMachine(
  { ...probe, states: { queued: { on: { CANCEL: [{ to: "cancelled", effect: "cancel" }] } }, ...ends, cancelled: {} } },
  { effects: { cancel: async () => ({ cancelledAt: 1 }) } },
);
defineMachine(
  {
    ...probe,
    states: {
      queued: {
        on: {
          CANCEL: [
            { to: "cancelled", effect: "cancel" },
            // @ts-expect-error cancelled has data, so entering it needs an effect
            { to: "cancelled" },
          ],
        },
      },
      ...ends,
      cancelled: {},
    },
  },
  { effects: { cancel: async () => ({ cancelledAt: 1 }) } },
);
