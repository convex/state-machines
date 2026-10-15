import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import app from "../schema";

// Test-only tables, for the two other ways to hold machines (shapes.test.ts),
// with the app's own tables. Two dots in the name, so none of this deploys.

// Two independent machines on one row, one union field each.
export const lampPower = v.union(
  v.object({ status: v.literal("off") }),
  v.object({ status: v.literal("on"), since: v.number() }),
);
export const lampColor = v.union(
  v.object({ status: v.literal("white") }),
  v.object({ status: v.literal("colored"), hue: v.number() }),
);

// A row that is itself the union. `title` and `rev` are in every member, so
// they're the row's own fields; the rest belongs to each state.
export const ticket = v.union(
  v.object({
    status: v.literal("open"),
    title: v.string(),
    rev: v.number(),
    openedBy: v.string(),
  }),
  v.object({
    status: v.literal("closed"),
    title: v.string(),
    rev: v.number(),
    resolution: v.string(),
  }),
);

export default defineSchema({
  ...app.tables,
  lamps: defineTable({ name: v.string(), power: lampPower, color: lampColor }),
  tickets: defineTable(ticket).index("by_status", ["status"]),
});
