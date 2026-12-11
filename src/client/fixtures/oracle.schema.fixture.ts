import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Test-only tables for the sends oracle (sends.oracle.test.ts), apart from the
// library's own fixtures, so that its scripted machines leave those tests as
// they are. Two dots in the name, so none of this deploys.

// A cell counts its steps in `n`, and each step flips it between open and
// held, so a link back to its sender's row moves where that row ends up.
export const cellState = v.union(
  v.object({ kind: v.literal("open"), n: v.number() }),
  v.object({ kind: v.literal("held"), n: v.number() }),
  v.object({ kind: v.literal("shut"), n: v.number() }),
);
// A second machine on the same row, born by the same events.
export const tagState = v.union(v.object({ kind: v.literal("plain") }), v.object({ kind: v.literal("marked") }));

export default defineSchema({
  // `name` is how the oracle's script and model know a row: its ID is production's.
  cells: defineTable({ name: v.string(), cellState, tagState }),
  // What effects and handlers write besides a state.
  notes: defineTable({ note: v.string() }),
});
