import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { BUILD_TIMEOUT_MS, MODELS } from "./lib/letsBuildIt";
import { defineMachine } from "./machines";

// One version's build: Let's Build It's watchdog lives here, per build, as
// it does in the real app. A version is created building (by the project
// machine's CREATE, RETRY or EDIT, which declare `starts: "version"`), tries
// fallback models, and ends once: ready, failed, timed out or cancelled. The
// three natural ends tell the project, as declared `sends`; a cancel came
// from the project, so it doesn't tell it back.
//
// The states and their data are `versions.build` in the schema
// (convex/states.ts). These are only the rules, then the code behind each
// named guard and effect. Each effect returns the data of the state it
// enters, and TypeScript checks it against that state's union member.

const toProject = (event: "BUILD_SUCCEEDED" | "BUILD_FAILED") =>
  ({ machine: "project", event, to: "projectId" }) as const;

export const version = defineMachine({
  id: "version",
  name: "A version's build",
  description: "One build of a project, the first or an edit. It ends once.",
  table: "versions",
  field: "build",
  initial: "building",

  // The generation pipeline reporting back.
  events: {
    SUCCEEDED: {},
    FAILED: { error: v.string() },
    TRY_FALLBACK: {},
  },
  // The project was deleted mid-build. Only the project machine can send it.
  receives: {
    CANCEL: { from: "project" },
  },

  guards: {
    hasFallbackModel: { description: "There's no other model left to try." },
  },

  effects: {
    tryNextModel: { returns: "building", description: "Moves the build to the next model." },
    finish: { returns: "ready", description: "Saves the app." },
    refundFailure: { returns: "failed", description: "Gives the build's credits back." },
    refundTimeout: { returns: "timedOut", description: "Gives the build's credits back." },
    refundCancel: { returns: "cancelled", description: "Gives the build's credits back." },
  },

  states: {
    building: {
      label: "Building",
      description: "The pipeline is generating it.",
      // The member has `timer: machineTimer`, so this is required. A step
      // that stays put (TRY_FALLBACK) keeps the same deadline.
      after: {
        ms: BUILD_TIMEOUT_MS,
        to: "timedOut",
        effect: "refundTimeout",
        sends: toProject("BUILD_FAILED"),
        label: "Times out",
        note: "credits back",
      },
      on: {
        SUCCEEDED: {
          to: "ready",
          effect: "finish",
          sends: toProject("BUILD_SUCCEEDED"),
          label: "Build succeeds",
        },
        FAILED: {
          to: "failed",
          effect: "refundFailure",
          sends: toProject("BUILD_FAILED"),
          label: "Build fails",
          note: "credits back",
        },
        TRY_FALLBACK: {
          guard: "hasFallbackModel",
          effect: "tryNextModel",
          label: "Try another model",
        },
        // The project asked, so there's no `sends` back to it.
        CANCEL: {
          to: "cancelled",
          effect: "refundCancel",
          label: "Cancelled",
          note: "credits back",
        },
      },
    },
    ready: { label: "Ready", description: "It built. Final.", final: true },
    failed: { label: "Failed", description: "The pipeline gave up. Final.", final: true },
    timedOut: { label: "Timed out", description: "The watchdog ended it. Final.", final: true },
    cancelled: { label: "Cancelled", description: "Its project was deleted. Final.", final: true },
  },
}).implement({
  guards: {
    hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined,
  },
  effects: {
    tryNextModel: async (_ctx, { state }) => ({ model: nextModel(state.model)! }),
    finish: async (_ctx, { state }) => ({ model: state.model, builtAt: Date.now() }),
    refundFailure: async (ctx, { row, state, event }) => ({
      model: state.model,
      error: event.error,
      refunded: await refund(ctx, row),
    }),
    refundTimeout: async (ctx, { row, state }) => ({
      model: state.model,
      refunded: await refund(ctx, row),
    }),
    refundCancel: async (ctx, { row }) => ({ refunded: await refund(ctx, row) }),
  },
});

function nextModel(model: string) {
  return MODELS[MODELS.indexOf(model as (typeof MODELS)[number]) + 1];
}

// Credits are app data: the account gets the build's cost back, in the same
// step that ends the build, so it happens exactly once (LBI #754).
async function refund(ctx: MutationCtx, version: Doc<"versions">) {
  const project = (await ctx.db.get("projects", version.projectId))!;
  const account = (await ctx.db.get("accounts", project.accountId))!;
  await ctx.db.patch("accounts", account._id, { credits: account.credits + version.cost });
  return version.cost;
}
