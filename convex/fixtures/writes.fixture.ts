import { v } from "convex/values";
// The public builder under a name v4's lint rule took for internal (Astra's repro).
import { internalMutation, mutation, mutation as internalMutationAlias } from "../functions";
import { project as projectMachine } from "../project";
import { version } from "../version";

// Writes and calls app code shouldn't make, through the app's builders
// (convex/functions.ts), for writeGuard.test.ts. Each is a compile error
// without the casts (types.check.ts proves that); these check the runtime
// guard catches them anyway. Two dots in the name, so none of this deploys.

type Loose = Record<string, unknown>;
type Writer = {
  insert: (table: string, value: Loose) => Promise<string>;
  patch: (...args: unknown[]) => Promise<void>;
  replace: (...args: unknown[]) => Promise<void>;
  delete: (...args: unknown[]) => Promise<void>;
};
type Loosely = (...args: unknown[]) => Promise<unknown>;

export const kinds = [
  "patchState",
  "patchName",
  "patchStateLegacy",
  "replaceProject",
  "insertProject",
  "insertVersion",
  "patchVersionState",
  "deleteProject",
  "deleteVersionLegacy",
  "insertTimer",
  "deleteHistory",
  "sendServerEvent",
  "destructuredSend",
  "purgeFromPublic",
] as const;

export const write = mutation({
  args: { kind: v.union(...kinds.map((kind) => v.literal(kind))), projectId: v.id("projects") },
  handler: async (ctx, { kind, projectId }) => {
    const db = ctx.db as unknown as Writer;
    const project = (await ctx.db.get("projects", projectId))!;
    const { _id, _creationTime, ...fields } = project;
    void _id;
    void _creationTime;
    const building = project.state.kind === "building" ? project.state.building : undefined;
    switch (kind) {
      case "patchState":
        return await db.patch("projects", projectId, { state: { kind: "deleted", deletedAt: 1 } });
      case "patchName":
        return await db.patch("projects", projectId, { name: "Space dog game" });
      case "patchStateLegacy":
        return await db.patch(projectId, { state: { kind: "noApp" } });
      case "replaceProject":
        return await db.replace("projects", projectId, { ...fields, name: "Renamed" });
      case "insertProject":
        await db.insert("projects", { ...fields, name: "Sneaky" });
        return;
      case "insertVersion":
        await db.insert("versions", {
          projectId,
          number: 9,
          purpose: "edit",
          request: "free app",
          cost: 0,
          state: { kind: "ready", model: "primary", builtAt: 1 },
        });
        return;
      case "patchVersionState":
        return await db.patch("versions", building!, { state: { kind: "ready", model: "primary", builtAt: 1 } });
      // Deleting a building version would leave its project building forever.
      case "deleteProject":
        return await db.delete("projects", projectId);
      case "deleteVersionLegacy":
        return await db.delete(building!);
      // The library's own tables.
      case "insertTimer":
        await db.insert("machineTimers", { machine: "version", subject: building!, event: "TIMED_OUT", dueAt: 1 });
        return;
      case "deleteHistory": {
        const first = await ctx.db.query("machineHistory").first();
        return await db.delete("machineHistory", first!._id);
      }
      // A public endpoint claiming the pipeline's report.
      case "sendServerEvent":
        await (version.send as Loosely)(ctx, building!, { type: "SUCCEEDED" });
        return;
      // The same, by a method pulled off the machine: v4's lint rule missed this.
      case "destructuredSend": {
        const { send } = version;
        await (send as Loosely)(ctx, building!, { type: "SUCCEEDED" });
        return;
      }
      case "purgeFromPublic":
        await (projectMachine.purge as Loosely)(ctx, projectId, { force: true });
        return;
    }
  },
});

// A public mutation that only looks internal by its builder's name.
export const renamed = internalMutationAlias({
  args: { versionId: v.id("versions") },
  handler: async (ctx, { versionId }) => {
    await (version.send as Loosely)(ctx, versionId, { type: "SUCCEEDED" });
  },
});

// Internal code that catches a machine step's error and carries on, as if
// the step had never happened. The step's writes before it threw would
// commit, so the builder fails the mutation anyway.
export const catches = internalMutation({
  args: { versionId: v.id("versions") },
  handler: async (ctx, { versionId }) => {
    try {
      return await version.send(ctx, versionId, { type: "FAILED", error: "The model gave up" });
    } catch {
      return { status: "caught" as const };
    }
  },
});
