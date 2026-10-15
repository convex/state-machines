import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { BUILD_COST, EDIT_COST, MODELS } from "./lib/letsBuildIt";
import { defineMachine } from "./machines";
import { version } from "./version";

// A Let's Build It project. Its stage mostly follows its versions: CREATE,
// RETRY and EDIT start a version (`starts`), the version's build ending sends
// BUILD_SUCCEEDED or BUILD_FAILED back (version.ts), and deleting mid-build
// cancels the version (`sends`). All of it happens in one transaction.
//
// The states and their data are `projects.stage` in the schema
// (convex/states.ts); `stageRev` is this machine's opt-in rev. Credits stay
// plain app data on `accounts`: CREATE and EDIT spend them here, and the
// version machine refunds them.

const cancelBuild = { machine: "version", event: "CANCEL", to: "stage.building" } as const;

export const project = defineMachine({
  id: "project",
  name: "Let's Build It project",
  description: "A kid's app, with credits. Its stage follows its versions.",
  table: "projects",
  field: "stage",
  rev: "stageRev",
  initial: "noApp",

  events: {
    CREATE: {},
    EDIT: { prompt: v.string() },
    RETRY: {},
    PROMOTE: {},
    DELETE: {},
  },
  // Only a version's declared `sends` can deliver these, so no caller can
  // claim a build succeeded.
  receives: {
    BUILD_SUCCEEDED: { from: "version" },
    BUILD_FAILED: { from: "version" },
  },

  // Each guard's description is the plain-English "why not".
  guards: {
    canAffordBuild: {
      description: `A build costs ${BUILD_COST} credits, and there aren't enough. Add some credits first.`,
    },
    canAffordEdit: {
      description: `An edit costs ${EDIT_COST} credits, and there aren't enough. Add some credits first.`,
    },
    hasEarlierVersion: { description: "There's no earlier working version to go back to." },
  },

  // Each effect returns the data of the state it enters (`returns`).
  effects: {
    startBuild: { returns: "building", description: `Spends ${BUILD_COST} credits and starts a version.` },
    startEdit: { returns: "editing", description: `Spends ${EDIT_COST} credits and starts a version.` },
    useFirstBuild: { returns: "ready", description: "The new version is the app." },
    keepFailedBuild: { returns: "failed", description: "Keeps the failed version, to show why." },
    useEdit: { returns: "ready", description: "The edit's version is current." },
    keepCurrent: { returns: "ready", description: "The current version stays." },
    useEarlierVersion: { returns: "ready", description: "Makes the previous working version current." },
    markDeleted: { returns: "deleted", description: "Notes when it was deleted." },
  },

  // Unions are flat, so hierarchy is declared here. The group's DELETE
  // applies to both states; editing has its own, which wins, because an
  // edit in flight has to be cancelled.
  groups: {
    hasApp: {
      label: "Has a working app",
      states: ["ready", "editing"],
      on: { DELETE: { to: "deleted", effect: "markDeleted", label: "Delete" } },
    },
  },

  states: {
    noApp: {
      label: "Not built yet",
      description: "The project exists, but nothing has been built.",
      on: {
        CREATE: {
          to: "building",
          guard: "canAffordBuild",
          effect: "startBuild",
          starts: "version",
          label: "Build it",
          note: `${BUILD_COST} credits`,
        },
        DELETE: { to: "deleted", effect: "markDeleted", label: "Delete" },
      },
    },
    building: {
      label: "Building",
      description: "The first version is building.",
      on: {
        BUILD_SUCCEEDED: { to: "ready", effect: "useFirstBuild", label: "Build succeeds" },
        BUILD_FAILED: { to: "failed", effect: "keepFailedBuild", label: "Build fails" },
        DELETE: {
          to: "deleted",
          effect: "markDeleted",
          sends: cancelBuild,
          label: "Delete",
          note: "cancels the build",
        },
      },
    },
    failed: {
      label: "Failed",
      description: "The first build failed or timed out, and its credits came back.",
      on: {
        RETRY: {
          to: "building",
          guard: "canAffordBuild",
          effect: "startBuild",
          starts: "version",
          label: "Retry",
          note: `${BUILD_COST} credits`,
        },
        DELETE: { to: "deleted", effect: "markDeleted", label: "Delete" },
      },
    },
    ready: {
      label: "Ready",
      description: "The app works and nothing is building.",
      on: {
        EDIT: {
          to: "editing",
          guard: "canAffordEdit",
          effect: "startEdit",
          starts: "version",
          label: "Edit it",
          note: `${EDIT_COST} credits`,
        },
        // No `to`: stays ready, with another version current.
        PROMOTE: {
          guard: "hasEarlierVersion",
          effect: "useEarlierVersion",
          label: "Use the previous version",
        },
      },
    },
    editing: {
      label: "Editing",
      description: "An edit is building. The current version still works.",
      on: {
        BUILD_SUCCEEDED: { to: "ready", effect: "useEdit", label: "Build succeeds" },
        BUILD_FAILED: { to: "ready", effect: "keepCurrent", label: "Build fails" },
        DELETE: {
          to: "deleted",
          effect: "markDeleted",
          sends: cancelBuild,
          label: "Delete",
          note: "cancels the edit",
        },
      },
    },
    deleted: {
      label: "Deleted",
      description: "The project was deleted. It is finished.",
      final: true,
    },
  },
}).implement({
  // Async and read-only, and each reads only what it needs: CREATE reads the
  // account, PROMOTE reads versions, a build ending reads neither.
  guards: {
    canAffordBuild: async (ctx, { row }) => (await creditsOf(ctx, row)) >= BUILD_COST,
    canAffordEdit: async (ctx, { row }) => (await creditsOf(ctx, row)) >= EDIT_COST,
    hasEarlierVersion: async (ctx, { row, state }) =>
      (await earlierReadyVersion(ctx, row._id, state.current)) !== null,
  },
  effects: {
    startBuild: async (ctx, { row }) => ({
      building: await startVersion(ctx, row, "create", `Make "${row.name}"`),
    }),
    startEdit: async (ctx, { row, state, event }) => ({
      current: state.current,
      building: await startVersion(ctx, row, "edit", event.prompt),
    }),
    useFirstBuild: async (_ctx, { state }) => ({ current: state.building }),
    keepFailedBuild: async (_ctx, { state }) => ({ lastBuild: state.building }),
    useEdit: async (_ctx, { state }) => ({ current: state.building }),
    keepCurrent: async (_ctx, { state }) => ({ current: state.current }),
    useEarlierVersion: async (ctx, { row, state }) => {
      const earlier = await earlierReadyVersion(ctx, row._id, state.current);
      if (!earlier) throw new Error(`${row.name} has no earlier version.`);
      return { current: earlier._id };
    },
    markDeleted: async () => ({ deletedAt: Date.now() }),
  },
  // In the machineHistory component.
  history: {
    // Keep what the kid asked for; nothing else from payloads is stored.
    record: (event) => (event.type === "EDIT" ? { prompt: event.prompt } : undefined),
    keep: 500,
  },
});

async function creditsOf(ctx: QueryCtx, project: Doc<"projects">) {
  return (await ctx.db.get("accounts", project.accountId))?.credits ?? 0;
}

// The newest ready version older than the current one.
async function earlierReadyVersion(ctx: QueryCtx, projectId: Id<"projects">, currentId: Id<"versions">) {
  const current = await ctx.db.get("versions", currentId);
  if (!current) return null;
  const older = await ctx.db
    .query("versions")
    .withIndex("by_project", (q) => q.eq("projectId", projectId).lt("number", current.number))
    .order("desc")
    .take(100);
  return older.find((item) => item.build.status === "ready") ?? null;
}

// Spends the credits and creates the version, building, in this step. The
// version machine arms its own timeout.
async function startVersion(
  ctx: MutationCtx,
  project: Doc<"projects">,
  kind: "create" | "edit",
  request: string,
) {
  const cost = kind === "create" ? BUILD_COST : EDIT_COST;
  const account = (await ctx.db.get("accounts", project.accountId))!;
  await ctx.db.patch("accounts", account._id, { credits: account.credits - cost });
  await ctx.db.patch("projects", project._id, { nextNumber: project.nextNumber + 1 });
  return await version.create(
    ctx,
    { projectId: project._id, number: project.nextNumber, kind, request, cost },
    { model: MODELS[0] },
  );
}
