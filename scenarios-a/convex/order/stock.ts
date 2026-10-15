import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../machines";

// Stock is plain app data on `products`, shared by every order. No machine
// owns it: placing an order takes from it (app code, before the order's
// machines exist: create has no effect), and the machines' effects put it
// back. Endpoints and effects get the same ctx type now, so one helper
// serves both.
//
// Contention: each of these reads and writes the product's one row, so two
// checkouts of the same product in the same moment conflict, and Convex
// retries one of them. That's correct (no overselling), but a hot product
// serialises every order, cancel and return that touches it.

/** Takes each line's quantity from its product, or throws and takes nothing. */
export async function reserveStock(ctx: MutationCtx, lines: { productId: Id<"products">; quantity: number }[]) {
  const priced: Doc<"orders">["lines"] = [];
  for (const line of lines) {
    const product = await ctx.db.get("products", line.productId);
    if (!product) throw new ConvexError({ code: "NOT_FOUND", message: "No such product." });
    if (line.quantity < 1 || product.stock < line.quantity)
      throw new ConvexError({
        code: "OUT_OF_STOCK",
        message: `Only ${product.stock} of ${product.name} left.`,
      });
    await ctx.db.patch("products", product._id, { stock: product.stock - line.quantity });
    priced.push({ productId: product._id, quantity: line.quantity, price: product.price });
  }
  return priced;
}

/** Puts each line's quantity back. */
export async function releaseStock(ctx: MutationCtx, lines: Doc<"orders">["lines"]) {
  for (const line of lines) {
    const product = await ctx.db.get("products", line.productId);
    if (product) await ctx.db.patch("products", product._id, { stock: product.stock + line.quantity });
  }
}
