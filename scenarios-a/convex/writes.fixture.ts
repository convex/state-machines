import { v } from "convex/values";
import { mutation } from "./functions";

// Writes app code shouldn't make, through the app's guarded `mutation`, for
// writeGuard.test.ts. Each is a compile error without the cast (the
// types.check.ts files prove that); this checks the runtime guard refuses
// them anyway. Two dots in the name, so none of this deploys.

type Writer = {
  insert: (table: string, value: Record<string, unknown>) => Promise<string>;
  delete: (table: string, id: string) => Promise<void>;
  patch: (table: string, id: string, value: Record<string, unknown>) => Promise<void>;
};

export const write = mutation({
  args: {
    op: v.union(v.literal("insert"), v.literal("patch"), v.literal("delete")),
    table: v.string(),
    id: v.optional(v.string()),
    value: v.any(),
  },
  handler: async (ctx, { op, table, id, value }) => {
    const db = ctx.db as unknown as Writer;
    if (op === "insert") await db.insert(table, value);
    else if (op === "delete") await db.delete(table, id!);
    else await db.patch(table, id!, value);
  },
});
