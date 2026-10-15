import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { BUILD_COST, EDIT_COST, MODELS } from "./lib/letsBuildIt";
import { defineMachine, type MutationCtx } from "./machines";
import { version } from "./version";

// A Let's Build It project. Its stage mostly follows its versions: CREATE,
// RETRY and EDIT create a version, the version's build ending tells the
// project BUILD_SUCCEEDED or BUILD_FAILED (version.ts), and deleting
// mid-build tells the version to CANCEL. All in one transaction.
//
// The states and their data are `projects.state` (convex/states.ts).
// Credits stay plain app data on `accounts`: CREATE and EDIT spend them
// here, and the version machine refunds them.

export const project = defineMachine(
  {
    name: "project",
    table: "projects",
    initial: "noApp",
    events: {
      public: { CREATE: {}, EDIT: { prompt: v.string() }, RETRY: {}, PROMOTE: {}, DELETE: {} },
      // Only a version's links can deliver these: no caller can claim a build succeeded.
      version: { BUILD_SUCCEEDED: {}, BUILD_FAILED: {} },
    },
    // Each guard's "why not".
    guards: {
      canAffordBuild: `A build costs ${BUILD_COST} credits, and there aren't enough. Add some credits first.`,
      canAffordEdit: `An edit costs ${EDIT_COST} credits, and there aren't enough. Add some credits first.`,
      hasEarlierVersion: "There's no earlier working version to go back to.",
    },
    // The group's DELETE applies to both states; editing has its own, which
    // wins, because an edit in flight has to be cancelled.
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
        on: {
          CREATE: { to: "building", guard: "canAffordBuild", effect: "startBuild", creates: "version", label: "Build it" },
          DELETE: { to: "deleted", effect: "markDeleted", label: "Delete" },
        },
      },
      building: {
        label: "Building",
        on: {
          BUILD_SUCCEEDED: { to: "ready", effect: "useBuild", label: "Build succeeds" },
          BUILD_FAILED: { to: "failed", effect: "keepFailedBuild", label: "Build fails" },
          DELETE: { to: "deleted", effect: "cancelBuild", sends: "version.CANCEL", label: "Delete" },
        },
      },
      failed: {
        label: "Failed",
        on: {
          RETRY: { to: "building", guard: "canAffordBuild", effect: "startBuild", creates: "version", label: "Retry" },
          DELETE: { to: "deleted", effect: "markDeleted", label: "Delete" },
        },
      },
      ready: {
        label: "Ready",
        on: {
          EDIT: { to: "editing", guard: "canAffordEdit", effect: "startEdit", creates: "version", label: "Edit it" },
          // No `to`: stays ready, with another version current.
          PROMOTE: { guard: "hasEarlierVersion", effect: "useEarlierVersion", label: "Use the previous version" },
        },
      },
      editing: {
        label: "Editing",
        on: {
          BUILD_SUCCEEDED: { to: "ready", effect: "useBuild", label: "Build succeeds" },
          BUILD_FAILED: { to: "ready", effect: "keepCurrent", label: "Build fails" },
          DELETE: { to: "deleted", effect: "cancelBuild", sends: "version.CANCEL", label: "Delete" },
        },
      },
      deleted: { label: "Deleted" },
    },
  },
  {
    // Async and read-only, and each reads only what it needs.
    guards: {
      canAffordBuild: async (ctx, { row }) => (await creditsOf(ctx, row)) >= BUILD_COST,
      canAffordEdit: async (ctx, { row }) => (await creditsOf(ctx, row)) >= EDIT_COST,
      hasEarlierVersion: async (ctx, { row, state }) => (await earlierReadyVersion(ctx, row._id, state.current)) !== null,
    },
    // Each returns the data of the state it enters.
    effects: {
      startBuild: async (ctx, { row }) => ({ building: await startVersion(ctx, row, "create", `Make "${row.name}"`) }),
      startEdit: async (ctx, { row, state, event }) => ({
        current: state.current,
        building: await startVersion(ctx, row, "edit", event.prompt),
      }),
      useBuild: async (_ctx, { state }) => ({ current: state.building }),
      keepFailedBuild: async (_ctx, { state }) => ({ lastBuild: state.building }),
      keepCurrent: async (_ctx, { state }) => ({ current: state.current }),
      useEarlierVersion: async (ctx, { row, state }) => {
        const earlier = await earlierReadyVersion(ctx, row._id, state.current);
        if (!earlier) throw new Error(`${row.name} has no earlier version.`);
        return { current: earlier._id };
      },
      cancelBuild: async (_ctx, { state, send }) => {
        send(version, state.building, { type: "CANCEL" });
        return { deletedAt: Date.now() };
      },
      markDeleted: async () => ({ deletedAt: Date.now() }),
    },
    // In the machineStore component. Keeps what the kid asked for; nothing
    // else from payloads is stored.
    history: {
      payload: (event) => (event.type === "EDIT" ? { prompt: event.prompt } : undefined),
      keep: 500,
    },
  },
);

async function creditsOf(ctx: QueryCtx, row: Doc<"projects">) {
  return (await ctx.db.get("accounts", row.accountId))?.credits ?? 0;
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
  return older.find((item) => item.state.kind === "ready") ?? null;
}

// Spends the credits and creates the version, building, in this step. The
// version machine arms its own timeout.
async function startVersion(
  ctx: MutationCtx,
  row: Doc<"projects">,
  purpose: "create" | "edit",
  request: string,
): Promise<Id<"versions">> {
  const cost = purpose === "create" ? BUILD_COST : EDIT_COST;
  const account = (await ctx.db.get("accounts", row.accountId))!;
  await ctx.db.patch("accounts", account._id, { credits: account.credits - cost });
  await ctx.db.patch("projects", row._id, { nextNumber: row.nextNumber + 1 });
  return await version.create(ctx, {
    projectId: row._id,
    number: row.nextNumber,
    purpose,
    request,
    cost,
    state: { kind: "building", model: MODELS[0] },
  });
}
