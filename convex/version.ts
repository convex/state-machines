import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./functions";
import { BUILD_TIMEOUT_MS, MODELS } from "./lib/letsBuildIt";
import { defineMachine } from "./lib/machine";
import schema from "./schema";

// One version's build: Let's Build It's watchdog lives here, per build, as
// it does in the real app. A project's BUILD, RETRY or EDIT creates one
// (`creates: "version"`), building. It may try fallback models, and ends
// once: ready, failed, timed out or cancelled. The three natural ends tell
// the project which version it was; a cancel came from the project, so it
// tells it nothing back.
//
// The states and their data are `versions.state` (convex/states.ts). These
// are the rules, then the code behind each name in them.

export const version = defineMachine(
  schema,
  {
    name: "version",
    table: "versions",
    events: {
      // The generation pipeline reporting back, from an internalMutation
      // (projects.report). A kid can't say a build worked.
      server: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} },
      // Its project: BUILD starts it, CANCEL is a delete mid-build.
      project: { BUILD: {}, CANCEL: {} },
    },
    guards: { hasFallbackModel: "There's no other model left to try." },
    states: {
      start: { on: { BUILD: { to: "building", effect: "firstModel", label: "Build" } } },
      building: {
        label: "Building",
        timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
        on: {
          SUCCEEDED: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED" }], label: "Build succeeds" },
          FAILED: { to: "failed", effect: "refundFailure", sends: [{ machine: "project", event: "BUILD_FAILED" }], label: "Build fails" },
          TIMED_OUT: { to: "timedOut", effect: "refundTimeout", sends: [{ machine: "project", event: "BUILD_FAILED" }], label: "Times out" },
          // No `to`: stays building, with the same deadline.
          TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel", label: "Try another model" },
          // The project asked, so nothing is sent back to it.
          CANCEL: { to: "cancelled", effect: "refundCancel", label: "Cancelled" },
        },
      },
      ready: { label: "Ready" },
      failed: { label: "Failed" },
      timedOut: { label: "Timed out" },
      cancelled: { label: "Cancelled" },
    },
  },
  {
    guards: {
      hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined,
    },
    // Each returns the whole state it enters.
    effects: {
      firstModel: async () => ({ kind: "building", model: MODELS[0] }),
      tryNextModel: async (_ctx, { state }) => ({ ...state, model: nextModel(state.model)! }),
      finish: async (_ctx, { state }) => ({ kind: "ready", model: state.model, builtAt: Date.now() }),
      refundFailure: async (ctx, { row, state, event }) => ({ kind: "failed", model: state.model, error: event.error, refunded: await refund(ctx, row) }),
      refundTimeout: async (ctx, { row, state }) => ({ kind: "timedOut", model: state.model, refunded: await refund(ctx, row) }),
      refundCancel: async (ctx, { row }) => ({ kind: "cancelled", refunded: await refund(ctx, row) }),
    },
    // A build that ends tells its project which version it was.
    links: {
      "project.BUILD_SUCCEEDED": { to: ({ row }) => row.projectId, payload: ({ id }) => ({ version: id }) },
      "project.BUILD_FAILED": { to: ({ row }) => row.projectId, payload: ({ id }) => ({ version: id }) },
    },
  },
);

function nextModel(model: string) {
  return MODELS[MODELS.indexOf(model as (typeof MODELS)[number]) + 1];
}

// Credits are app data: the account gets the build's cost back, in the same
// step that ends the build, so it happens exactly once (LBI #754).
async function refund(ctx: MutationCtx, row: Doc<"versions">) {
  const owner = (await ctx.db.get("projects", row.projectId))!;
  const account = (await ctx.db.get("accounts", owner.accountId))!;
  await ctx.db.patch("accounts", account._id, { credits: account.credits + row.cost });
  return row.cost;
}
