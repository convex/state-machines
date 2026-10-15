import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { defineMachine } from "../machines";
import { job } from "./job";

// Compile-time checks for scenario 5. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const jobId: Id<"jobs">;

export async function writes() {
  await ctx.db.patch("jobs", jobId, { prompt: "a dog" }); // app data
  // @ts-expect-error requeueing by hand: the run belongs to its machine
  await ctx.db.patch("jobs", jobId, { run: { status: "queued", attempt: 2 } });
  // @ts-expect-error jobs are created by job.create(), in `queued`
  await ctx.db.insert("jobs", { userId: "ana", prompt: "a cat", run: { status: "queued", attempt: 1 } });
}

export async function creating() {
  await job.create(ctx, { userId: "ana", prompt: "a cat" }, { attempt: 1 });
  // @ts-expect-error create starts a job queued, so it can't be handed a worker
  await job.create(ctx, { userId: "ana", prompt: "a cat" }, { attempt: 1, workerId: "w1" });
}

// The library bug that lib/oneOf.ts works around: a list of alternatives,
// which the runtime runs in order, doesn't compile, even with one item.
// When the library is fixed, this directive goes unused and fails the build.
const probe = {
  id: "jobProbe",
  table: "jobs",
  field: "run",
  initial: "queued",
  events: { CANCEL: {} },
  effects: { cancel: { returns: "cancelled", description: "Cancels it." } },
} as const;
const timeout = { after: { ms: 1, to: "cancelled", effect: "cancel" } } as const;
defineMachine({
  ...probe,
  states: {
    queued: {
      on: {
        // @ts-expect-error "not assignable to type 'never'"
        CANCEL: [{ to: "cancelled", effect: "cancel" }],
      },
    },
    running: timeout,
    stalled: {},
    retrying: timeout,
    succeeded: { final: true },
    failed: { final: true },
    cancelled: { final: true },
  },
});
