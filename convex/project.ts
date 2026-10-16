import type { Auth } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { DatabaseReader } from "./_generated/server";
import type { MutationCtx } from "./functions";
import { BUILD_COST, EDIT_COST } from "./lib/letsBuildIt";
import { defineMachine } from "./lib/machine";
import schema from "./schema";
import { version } from "./version";

// A Let's Build It project. The kid who owns it sends its events. Its stage
// mostly follows its versions: BUILD, RETRY and EDIT create a version, the
// version's build ending tells the project BUILD_SUCCEEDED or BUILD_FAILED
// (version.ts), and deleting mid-build tells the version to CANCEL. All in
// one transaction.
//
// The states and their data are `projects.state` (convex/states.ts).
// Credits stay plain app data on `accounts`: BUILD and EDIT spend them
// here, and the version machine refunds them.

export const project = defineMachine(
  schema,
  {
    name: "project",
    table: "projects",
    callers: { owner: "Only the kid who owns this project can do that." },
    events: {
      owner: { CREATE: {}, BUILD: {}, EDIT: { prompt: v.string() }, RETRY: {}, PROMOTE: {}, DELETE: {} },
      // A project the server makes for a kid: an import, or the seed.
      server: { IMPORT: {} },
      // Only a version's links send these. `from` says which version.
      version: { BUILD_SUCCEEDED: {}, BUILD_FAILED: {} },
    },
    // Each guard's "why not".
    guards: {
      canAffordBuild: `A build costs ${BUILD_COST} credits, and there aren't enough. Add some credits first.`,
      canAffordEdit: `An edit costs ${EDIT_COST} credits, and there aren't enough. Add some credits first.`,
      hasEarlierVersion: "There's no earlier working version to go back to.",
      isItsBuild: "That isn't the version this project is building.",
    },
    states: {
      start: { on: { CREATE: { to: "noApp" }, IMPORT: { to: "noApp" } } },
      noApp: {
        on: {
          BUILD: { to: "building", guard: "canAffordBuild", effect: "startBuild", creates: { machine: "version", event: "BUILD" } },
          DELETE: { to: "deleted", effect: "markDeleted" },
        },
      },
      building: {
        on: {
          BUILD_SUCCEEDED: { to: "ready", guard: "isItsBuild", effect: "useBuild" },
          BUILD_FAILED: { to: "failed", guard: "isItsBuild", effect: "keepFailedBuild" },
          // The project is gone whatever the version says, so a refusal (a version already ended) is ignored.
          DELETE: { to: "deleted", effect: "markDeleted", sends: [{ machine: "version", event: "CANCEL", onRefused: "ignore" }] },
        },
      },
      failed: {
        on: {
          RETRY: { to: "building", guard: "canAffordBuild", effect: "startBuild", creates: { machine: "version", event: "BUILD" } },
          DELETE: { to: "deleted", effect: "markDeleted" },
        },
      },
      ready: {
        on: {
          EDIT: { to: "editing", guard: "canAffordEdit", effect: "startEdit", creates: { machine: "version", event: "BUILD" } },
          // No `to`: stays ready, with another version current.
          PROMOTE: { guard: "hasEarlierVersion", effect: "useEarlierVersion" },
          DELETE: { to: "deleted", effect: "markDeleted" },
        },
      },
      editing: {
        on: {
          BUILD_SUCCEEDED: { to: "ready", guard: "isItsBuild", effect: "useBuild" },
          BUILD_FAILED: { to: "ready", guard: "isItsBuild", effect: "keepCurrent" },
          // An edit in flight is cancelled, and refunded.
          DELETE: { to: "deleted", effect: "markDeleted", sends: [{ machine: "version", event: "CANCEL", onRefused: "ignore" }] },
        },
      },
      deleted: {},
    },
  },
  {
    callers: {
      owner: async (ctx, { row }) => (await accountOf(ctx))?._id === row.accountId,
    },
    // Read-only, and each reads only what it needs.
    guards: {
      canAffordBuild: async (ctx, { row }) => (await creditsOf(ctx.db, row.accountId)) >= BUILD_COST,
      canAffordEdit: async (ctx, { row }) => (await creditsOf(ctx.db, row.accountId)) >= EDIT_COST,
      hasEarlierVersion: async (ctx, { row, state }) => (await earlierReadyVersion(ctx.db, row._id, state.current)) !== null,
      // The library says who sent it: a stray version can't make itself current.
      isItsBuild: (_ctx, { state, from }) => from.id === state.building,
    },
    // Each returns the whole state it enters.
    effects: {
      startBuild: async (ctx, { row, create }) => ({
        kind: "building",
        building: await create(version, await charge(ctx, row, "create", `Make "${row.name}"`), { type: "BUILD" }),
      }),
      startEdit: async (ctx, { row, state, event, create }) => ({
        kind: "editing",
        current: state.current,
        building: await create(version, await charge(ctx, row, "edit", event.prompt), { type: "BUILD" }),
      }),
      // isItsBuild passed, so the version that sent it is `state.building`.
      useBuild: async (_ctx, { state }) => ({ kind: "ready", current: state.building }),
      keepFailedBuild: async (_ctx, { state }) => ({ kind: "failed", lastBuild: state.building }),
      keepCurrent: async (_ctx, { state }) => ({ kind: "ready", current: state.current }),
      useEarlierVersion: async (ctx, { row, state }) => {
        const earlier = await earlierReadyVersion(ctx.db, row._id, state.current);
        if (!earlier) throw new Error(`${row.name} has no earlier version.`);
        return { ...state, current: earlier._id };
      },
      markDeleted: async () => ({ kind: "deleted", deletedAt: Date.now() }),
    },
    // Deleting mid-build cancels the version it was building.
    links: {
      "version.CANCEL": ({ state }) => state.building,
    },
  },
);

/** The signed-in kid's account: the one whose `subject` is their identity's. */
export async function accountOf(ctx: { db: DatabaseReader; auth: Auth }) {
  const identity = await ctx.auth.getUserIdentity();
  return identity && (await ctx.db.query("accounts").withIndex("by_subject", (q) => q.eq("subject", identity.subject)).unique());
}

async function creditsOf(db: DatabaseReader, accountId: Id<"accounts">) {
  return (await db.get("accounts", accountId))?.credits ?? 0;
}

// The newest ready version older than the current one, straight off an index.
async function earlierReadyVersion(db: DatabaseReader, projectId: Id<"projects">, currentId: Id<"versions">) {
  const current = await db.get("versions", currentId);
  if (!current) return null;
  return await db
    .query("versions")
    .withIndex("by_project_state", (q) => q.eq("projectId", projectId).eq("state.kind", "ready").lt("number", current.number))
    .order("desc")
    .first();
}

// Spends the credits for a build, and returns the new version's fields. The
// effect creates it, and the version machine arms its own timeout.
async function charge(ctx: MutationCtx, row: Doc<"projects">, purpose: "create" | "edit", request: string) {
  const cost = purpose === "create" ? BUILD_COST : EDIT_COST;
  const account = await ctx.db.get("accounts", row.accountId);
  // canAffordBuild or canAffordEdit read it a moment ago, in this transaction.
  if (!account) throw new Error(`${row.name}'s account is gone.`);
  await ctx.db.patch("accounts", account._id, { credits: account.credits - cost });
  await ctx.db.patch("projects", row._id, { nextNumber: row.nextNumber + 1 });
  return { projectId: row._id, number: row.nextNumber, purpose, request, cost };
}
