import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Test-only tables for the deadline timers oracle (timers.oracle.test.ts),
// apart from the library's own fixtures, so its scripted machines leave those
// tests as they are. Two dots in the name, so none of this deploys.

// `ticking` holds two deadlines the library owns: TICK's, which repeats, and
// DUE's, which leaves. `waiting` holds one its effect writes from the event.
// DUE is a timer in both states, at a different field in each.
export const timedState = v.union(
  v.object({ kind: v.literal("idle") }),
  v.object({ kind: v.literal("ticking"), tickBy: v.number(), endBy: v.number() }),
  v.object({ kind: v.literal("waiting"), dueBy: v.number() }),
);
// How a row's timer steps behave: `broken` throws, `stuck` stays in waiting with its deadline still past.
export const mode = v.union(v.literal("ok"), v.literal("broken"), v.literal("stuck"));

// `name` is how the oracle's model knows a row: its ID is production's.
const timed = () =>
  defineTable({ name: v.string(), mode, state: timedState })
    .index("by_state_tickBy", ["state.kind", "state.tickBy"])
    .index("by_state_endBy", ["state.kind", "state.endBy"])
    .index("by_state_dueBy", ["state.kind", "state.dueBy"]);

export default defineSchema({
  // Two machines with the same rules, on two tables, so one's failures can be shown not to touch the other.
  jobs: timed(),
  alarms: timed(),
});
