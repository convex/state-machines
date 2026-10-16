import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./functions";
import { BUILD_TIMEOUT_MS, MODELS, type Model } from "./lib/letsBuildIt";
import { defineMachine } from "./lib/machine";
import schema from "./schema";

// One version's build: Let's Build It's watchdog lives here, per build, as
// it does in the real app. A project's BUILD, RETRY or EDIT creates one,
// building. It may try fallback models, and ends once: ready, failed, timed
// out or cancelled. The three natural ends tell the project; a cancel came
// from the project, so it tells it nothing back.
//
// A version ending is its own fact: the refund has happened. So its links
// ignore whatever the project does with the news (it refuses a stray
// version, or it has moved on) and history records it, rather than undo the
// ending.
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
      start: { on: { BUILD: { to: "building", effect: "firstModel" } } },
      building: {
        timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
        on: {
          SUCCEEDED: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED", onRefused: "ignore" }] },
          FAILED: { to: "failed", effect: "refundFailure", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "ignore" }] },
          TIMED_OUT: { to: "timedOut", effect: "refundTimeout", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "ignore" }] },
          // No `to`: stays building, with the same deadline.
          TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel" },
          // The project asked, so nothing is sent back to it.
          CANCEL: { to: "cancelled", effect: "refundCancel" },
        },
      },
      ready: {},
      failed: {},
      timedOut: {},
      cancelled: {},
    },
  },
  {
    guards: {
      hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined,
    },
    // Each returns the whole state it enters.
    effects: {
      firstModel: async () => ({ kind: "building", model: MODELS[0] }),
      // hasFallbackModel passed, so there is a next one.
      tryNextModel: async (_ctx, { state }) => ({ ...state, model: nextModel(state.model) ?? state.model }),
      finish: async (_ctx, { state }) => ({ kind: "ready", model: state.model, builtAt: Date.now() }),
      refundFailure: async (ctx, { row, state, event }) => ({ kind: "failed", model: state.model, error: event.error, refunded: await refund(ctx, row) }),
      refundTimeout: async (ctx, { row, state }) => ({ kind: "timedOut", model: state.model, refunded: await refund(ctx, row) }),
      refundCancel: async (ctx, { row }) => ({ kind: "cancelled", refunded: await refund(ctx, row) }),
    },
    // A build that ends tells its project. The project knows it by `from`.
    links: {
      "project.BUILD_SUCCEEDED": ({ row }) => row.projectId,
      "project.BUILD_FAILED": ({ row }) => row.projectId,
    },
  },
);

function nextModel(model: Model): Model | undefined {
  return MODELS[MODELS.indexOf(model) + 1];
}

// Credits are app data: the account gets the build's cost back, in the same
// step that ends the build, so it happens exactly once (LBI #754). A project
// or account an operator purged gets nothing, and the state says so.
async function refund(ctx: MutationCtx, row: Doc<"versions">) {
  const project = await ctx.db.get("projects", row.projectId);
  const account = project && (await ctx.db.get("accounts", project.accountId));
  if (!account) return 0;
  await ctx.db.patch("accounts", account._id, { credits: account.credits + row.cost });
  return row.cost;
}
