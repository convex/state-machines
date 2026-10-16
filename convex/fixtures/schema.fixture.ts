import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { machineTables } from "../lib/machine";

// Test-only tables for the library's own tests (machine.test.ts). Two dots
// in the name, so none of this deploys.

// Two machines on one row: one `<name>State` field each.
export const powerState = v.union(v.object({ kind: v.literal("off") }), v.object({ kind: v.literal("on"), since: v.number() }));
export const colorState = v.union(v.object({ kind: v.literal("white") }), v.object({ kind: v.literal("colored"), hue: v.number() }));

// A job: a guarded start, due times in the data, two timers in one state,
// and a timer that chooses through guards.
export const jobState = v.union(
  v.object({ kind: v.literal("queued") }),
  v.object({ kind: v.literal("running"), attempt: v.number(), deadline: v.number(), note: v.string() }),
  v.object({ kind: v.literal("waiting"), attempt: v.number(), retryAt: v.number() }),
  v.object({ kind: v.literal("done"), attempt: v.number() }),
  v.object({ kind: v.literal("failed"), attempt: v.number(), reason: v.string() }),
);

// A room and its guests: a fan-out, `from`, and refusals that are ignored.
export const roomState = v.union(
  v.object({ kind: v.literal("open"), inside: v.number(), lastLeft: v.optional(v.string()) }),
  v.object({ kind: v.literal("closed"), closedAt: v.number() }),
);
export const guestState = v.union(
  v.object({ kind: v.literal("inside") }),
  v.object({ kind: v.literal("left"), leftAt: v.number() }),
  v.object({ kind: v.literal("sentHome") }),
);

// A ping that tells itself again: link cycles, depth and the budget.
export const pingState = v.union(v.object({ kind: v.literal("counting"), hits: v.number(), stopAt: v.number() }));

// A poll that ticks while it's watching: a periodic timer, re-entry, and a
// timer its guard refuses.
export const pollState = v.union(v.object({ kind: v.literal("watching"), ticks: v.number(), stopAt: v.number() }), v.object({ kind: v.literal("stopped") }));

// Bytes, a bigint and a float, for expectedState's comparison.
export const vaultState = v.union(v.object({ kind: v.literal("locked"), key: v.bytes(), version: v.int64(), weight: v.number() }));

export default defineSchema({
  ...machineTables,
  lamps: defineTable({ name: v.string(), powerState, colorState }),
  jobs: defineTable({ owner: v.string(), state: jobState }),
  rooms: defineTable({ name: v.string(), state: roomState }),
  guests: defineTable({ roomId: v.id("rooms"), name: v.string(), state: guestState }).index("by_room", ["roomId"]),
  pings: defineTable({ state: pingState }),
  polls: defineTable({ state: pollState }),
  vaults: defineTable({ state: vaultState }),
});
