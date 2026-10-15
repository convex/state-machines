import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { BUILD_TIMEOUT_MS, MODELS } from "./lib/letsBuildIt";
import { defineMachine, type MutationCtx } from "./machines";
import { project } from "./project";

// One version's build: Let's Build It's watchdog lives here, per build, as
// it does in the real app. A version is created building (by the project's
// CREATE, RETRY or EDIT, which declare `creates: "version"`), may try
// fallback models, and ends once: ready, failed, timed out or cancelled. The
// three natural ends tell the project; a cancel came from the project, so it
// doesn't tell it back.
//
// The states and their data are `versions.state` (convex/states.ts). These
// are the rules, then the code behind each named guard and effect.

export const version = defineMachine(
  {
    name: "version",
    table: "versions",
    initial: "building",
    events: {
      // The generation pipeline reporting back. Server events: only an
      // internalMutation can send them, so a kid can't say a build worked.
      server: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} },
      // Its project was deleted mid-build.
      project: { CANCEL: {} },
    },
    guards: { hasFallbackModel: "There's no other model left to try." },
    states: {
      building: {
        label: "Building",
        timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
        on: {
          SUCCEEDED: { to: "ready", effect: "finish", sends: "project.BUILD_SUCCEEDED", label: "Build succeeds" },
          FAILED: { to: "failed", effect: "refundFailure", sends: "project.BUILD_FAILED", label: "Build fails" },
          TIMED_OUT: { to: "timedOut", effect: "refundTimeout", sends: "project.BUILD_FAILED", label: "Times out" },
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
    effects: {
      // Staying put: only what changes.
      tryNextModel: async (_ctx, { state }) => ({ model: nextModel(state.model)! }),
      finish: async (_ctx, { row, state, send }) => {
        send(project, row.projectId, { type: "BUILD_SUCCEEDED" });
        return { model: state.model, builtAt: Date.now() };
      },
      refundFailure: async (ctx, { row, state, event, send }) => {
        send(project, row.projectId, { type: "BUILD_FAILED" });
        return { model: state.model, error: event.error, refunded: await refund(ctx, row) };
      },
      refundTimeout: async (ctx, { row, state, send }) => {
        send(project, row.projectId, { type: "BUILD_FAILED" });
        return { model: state.model, refunded: await refund(ctx, row) };
      },
      refundCancel: async (ctx, { row }) => ({ refunded: await refund(ctx, row) }),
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
