import { v } from "convex/values";
import { mutation } from "../functions";

// Writes app code shouldn't make, through the app's guarded `mutation`
// (convex/functions.ts), for writeGuard.test.ts. Each is a compile error
// without the casts (types.check.ts proves that); these check the runtime
// guard catches them anyway. Two dots in the name, so none of this deploys.

type Loose = Record<string, unknown>;
type Writer = {
  insert: (table: string, value: Loose) => Promise<string>;
  patch: (...args: unknown[]) => Promise<void>;
  replace: (...args: unknown[]) => Promise<void>;
};

export const write = mutation({
  args: {
    kind: v.union(
      v.literal("patchStage"),
      v.literal("patchRev"),
      v.literal("patchName"),
      v.literal("patchStageLegacy"),
      v.literal("replaceSame"),
      v.literal("replaceStage"),
      v.literal("insertProject"),
      v.literal("insertVersion"),
      v.literal("patchVersionBuild"),
    ),
    projectId: v.id("projects"),
  },
  handler: async (ctx, { kind, projectId }) => {
    const db = ctx.db as unknown as Writer;
    const project = (await ctx.db.get("projects", projectId))!;
    const { _id, _creationTime, ...fields } = project;
    void _id;
    void _creationTime;
    switch (kind) {
      case "patchStage":
        return await db.patch("projects", projectId, { stage: { status: "deleted", deletedAt: 1 } });
      case "patchRev":
        return await db.patch("projects", projectId, { stageRev: 99 });
      case "patchName":
        return await db.patch("projects", projectId, { name: "Space dog game" });
      case "patchStageLegacy":
        return await db.patch(projectId, { stage: { status: "noApp" } });
      case "replaceSame":
        return await db.replace("projects", projectId, { ...fields, name: "Renamed" });
      case "replaceStage":
        return await db.replace("projects", projectId, { ...fields, stage: { status: "noApp" } });
      case "insertProject":
        await db.insert("projects", { ...fields, name: "Sneaky" });
        return;
      case "insertVersion":
        await db.insert("versions", {
          projectId,
          number: 9,
          kind: "edit",
          request: "free app",
          cost: 0,
          build: { status: "ready", model: "primary", builtAt: 1 },
        });
        return;
      case "patchVersionBuild": {
        if (project.stage.status !== "building") throw new Error("Not building.");
        return await db.patch("versions", project.stage.building, {
          build: { status: "ready", model: "primary", builtAt: 1 },
        });
      }
    }
  },
});
