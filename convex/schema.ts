import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { projectState, versionState } from "./states";

// Let's Build It. Each machine's states are the `state` field of its table
// (convex/states.ts), and nothing else about the machine is on the row.
// Credits are plain app data on `accounts`: no machine owns them, and
// effects spend and refund them.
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
    state: projectState,
  })
    .index("by_account", ["accountId"])
    // "Every project that's building" is an ordinary index.
    .index("by_state", ["state.kind"]),

  versions: defineTable({
    projectId: v.id("projects"),
    number: v.number(),
    purpose: v.union(v.literal("create"), v.literal("edit")),
    request: v.string(),
    cost: v.number(),
    // The version machine's state (version.ts).
    state: versionState,
  })
    .index("by_project", ["projectId", "number"])
    .index("by_state", ["state.kind"]),
});
