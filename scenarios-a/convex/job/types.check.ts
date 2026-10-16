import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import schema from "../schema";
import { job } from "./job";

// Compile-time checks for scenario 5. Nothing runs this file. Each
// expected error must really be an error when this app typechecks.
declare const ctx: MutationCtx;
declare const jobId: Id<"jobs">;

export async function writes() {
  await ctx.db.patch("jobs", jobId, { prompt: "a dog" });
  // @ts-expect-error requeueing by hand: the run belongs to its machine
  await ctx.db.patch("jobs", jobId, { state: { kind: "queued", attempt: 2 } });
  // @ts-expect-error jobs are created by job.create()
  await ctx.db.insert("jobs", { userId: "ana", prompt: "a cat", state: { kind: "queued", attempt: 1 } });
}

export async function creating() {
  await job.create(ctx, { userId: "ana", prompt: "a cat" }, { type: "ENQUEUE" });
  await job.create(
    ctx,
    {
      userId: "ana",
      prompt: "a cat",
      // @ts-expect-error start chooses queued and attempt 1, not the caller
      state: { kind: "running", attempt: 1, workerId: "w1", startedAt: 1, deadline: 1 },
    },
    { type: "ENQUEUE" },
  );
}

export async function senders() {
  await job.send(ctx, jobId, { type: "CANCEL" });
  await job.sendServer(ctx, jobId, { type: "HEARTBEAT", attempt: 1 });
  // @ts-expect-error a worker's report needs sendServer
  await job.send(ctx, jobId, { type: "SUCCEEDED", attempt: 1, output: "x" });
  // @ts-expect-error the timer's event comes only from its timer
  await job.sendServer(ctx, jobId, { type: "STALLED" });
  // @ts-expect-error inspect no longer accepts server events, even for internal callers
  await job.inspect(ctx, jobId, [{ type: "START", workerId: "w1" }]);
  // Allowed by the types on any mutation ctx. The lint rule must police this.
  await job.sendServer(ctx, jobId, { type: "CANCEL" });
}

// Guarded alternatives still compile; an error is reported on its item.
const probe = { name: "jobProbe", table: "jobs", events: { server: { ENQUEUE: {}, CANCEL: {} } } } as const;
const ends = { running: {}, retrying: {}, succeeded: {}, failed: {} } as const;
const code = {
  effects: {
    enqueue: async () => ({ kind: "queued" as const, attempt: 1 }),
    cancel: async () => ({ kind: "cancelled" as const, cancelledAt: 1 }),
  },
};
defineMachine(
  schema,
  {
    ...probe,
    states: {
      start: { on: { ENQUEUE: { to: "queued", effect: "enqueue" } } },
      queued: { on: { CANCEL: [{ to: "cancelled", effect: "cancel" }] } },
      ...ends,
      cancelled: {},
    },
  },
  code,
);
defineMachine(
  schema,
  {
    ...probe,
    states: {
      start: { on: { ENQUEUE: { to: "queued", effect: "enqueue" } } },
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
  code,
);
