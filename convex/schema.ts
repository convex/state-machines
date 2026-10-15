import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { projectStage, versionBuild } from "./states";

// Let's Build It, with each machine's states as a union field on its table
// (convex/states.ts). Credits are plain app data on `accounts`: no machine
// owns them, and effects spend and refund them.
export default defineSchema({
  accounts: defineTable({
    name: v.string(),
    credits: v.number(),
  }),

  projects: defineTable({
    accountId: v.id("accounts"),
    name: v.string(),
    nextNumber: v.number(),
    // The project machine's state (project.ts).
    stage: projectStage,
    // +1 per step of the project machine, so a stale click can be refused
    // (`expectedRev`) and history has an order. Opt-in, per machine.
    stageRev: v.number(),
  })
    .index("by_account", ["accountId"])
    // "Every project that's building" is an ordinary index.
    .index("by_stage", ["stage.status"]),

  versions: defineTable({
    projectId: v.id("projects"),
    number: v.number(),
    kind: v.union(v.literal("create"), v.literal("edit")),
    request: v.string(),
    cost: v.number(),
    // The version machine's state (version.ts).
    build: versionBuild,
  })
    .index("by_project", ["projectId", "number"])
    .index("by_build", ["build.status"]),
});
