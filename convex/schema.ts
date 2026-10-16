import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { machineTables } from "./lib/machine";
import { projectState, versionState } from "./states";

// Let's Build It. Each machine's states are its table's `state` field
// (convex/states.ts), and nothing else about a machine is on the row: its
// timers and history are the library's two tables. Credits are plain app
// data on `accounts`: effects spend and refund them.
export default defineSchema({
  ...machineTables,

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
    // A project's newest ready version before a number, without a scan (PROMOTE).
    .index("by_project_state", ["projectId", "state.kind", "number"])
    .index("by_state", ["state.kind"]),

  // The pipeline's reports, by the pipeline's own ID, so a retried report
  // runs once (projects.report). Duplicates stop at the boundary.
  reports: defineTable({ reportId: v.string() }).index("by_reportId", ["reportId"]),
});
