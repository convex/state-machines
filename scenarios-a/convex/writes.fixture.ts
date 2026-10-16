import { v } from "convex/values";
import { internalMutation, mutation } from "./functions";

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

// Public builder, even when the method is destructured: the runtime brand wins.
import { payment } from "./order/payment";
export const publicServer = mutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    const { send } = payment;
    return await send(ctx, orderId, { type: "AUTHORISED", authorisationId: "forged" } as never);
  },
});

// A caller's catch must not commit the stock released by a failed CANCEL.
export const caughtPaymentError = mutation({
  args: { orderId: v.id("orders") },
  handler: async (ctx, { orderId }) => {
    try {
      return await payment.send(ctx, orderId, { type: "CANCEL" });
    } catch {
      await ctx.db.insert("notifications", { to: "operator", text: "Caught cancellation failure" });
      return { status: "caught" as const };
    }
  },
});

export const internalPlace = internalMutation({
  args: { customerId: v.string(), productId: v.id("products") },
  handler: async (ctx, { customerId, productId }) =>
    await payment.create(ctx, { customerId, lines: [{ productId, quantity: 1, price: 12 }], total: 12 }, { type: "PLACE" }),
});
