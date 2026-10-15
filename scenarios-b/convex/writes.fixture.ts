import { v } from "convex/values";
import { mutation } from "./functions";

// The direct state writes an agent might reach for, through the app's
// guarded `mutation` (functions.ts), for the tests. Each is a compile error
// without the cast (scenarios.check.ts proves a few); this checks the runtime
// guard catches them anyway. Two dots in the name, so none of this deploys.

type Writer = { patch: (table: string, id: string, value: Record<string, unknown>) => Promise<void> };

export const patch = mutation({
  args: { table: v.string(), id: v.string(), value: v.any() },
  handler: async (ctx, { table, id, value }) => {
    await (ctx.db as unknown as Writer).patch(table, id, value);
  },
});
