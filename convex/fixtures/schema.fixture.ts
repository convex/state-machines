import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import app from "../schema";

// Test-only tables for the library's own tests (machine.test.ts), with the
// app's tables. Two dots in the name, so none of this deploys.

// Two machines on one row: one `<name>State` field each.
export const powerState = v.union(
  v.object({ kind: v.literal("off") }),
  v.object({ kind: v.literal("on"), since: v.number() }),
);
export const colorState = v.union(
  v.object({ kind: v.literal("white") }),
  v.object({ kind: v.literal("colored"), hue: v.number() }),
);

// A job: due times in the data, two timers in one state, a timer that
// chooses through guards, and partial updates while it stays put.
export const jobState = v.union(
  v.object({ kind: v.literal("queued") }),
  v.object({ kind: v.literal("running"), attempt: v.number(), deadline: v.number(), note: v.string() }),
  v.object({ kind: v.literal("waiting"), attempt: v.number(), retryAt: v.number() }),
  v.object({ kind: v.literal("done"), attempt: v.number() }),
  v.object({ kind: v.literal("failed"), attempt: v.number(), reason: v.string() }),
);

// A room and its guests: fan-out, a payload, and links that are refused.
export const roomState = v.union(
  v.object({ kind: v.literal("open"), inside: v.number(), lastLeft: v.optional(v.id("guests")) }),
  v.object({ kind: v.literal("closed"), closedAt: v.number() }),
);
export const guestState = v.union(
  v.object({ kind: v.literal("inside") }),
  v.object({ kind: v.literal("left"), leftAt: v.number() }),
  v.object({ kind: v.literal("sentHome") }),
);

export default defineSchema({
  ...app.tables,
  lamps: defineTable({ name: v.string(), powerState, colorState }),
  jobs: defineTable({ owner: v.string(), state: jobState }),
  rooms: defineTable({ name: v.string(), state: roomState }),
  guests: defineTable({ roomId: v.id("rooms"), name: v.string(), state: guestState }).index("by_room", ["roomId"]),
});
