import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { MutationCtx } from "../functions";

// Stock is plain app data on `products`, shared by every order. No machine
// owns it: the payment's start takes from it, so any code that places an
// order does, and its effects put it back.
//
// Contention: each of these reads and writes the product's one row, so two
// checkouts of the same product in the same moment conflict, and Convex
// retries one of them. That's correct (no overselling), but a hot product
// serialises every order, cancel and return that touches it.

/** Each line at its product's price: the new order's fields. Reads only. */
export async function priceLines(db: DatabaseReader, lines: { productId: Id<"products">; quantity: number }[]) {
  const priced: Doc<"orders">["lines"] = [];
  for (const line of lines) {
    const product = await db.get("products", line.productId);
    if (!product) throw new ConvexError({ code: "NOT_FOUND", message: "No such product." });
    priced.push({ productId: product._id, quantity: line.quantity, price: product.price });
  }
  return priced;
}

/** Takes each line's quantity from its product, or throws and takes nothing. */
export async function takeStock(ctx: MutationCtx, lines: Doc<"orders">["lines"]) {
  for (const line of lines) {
    const product = (await ctx.db.get("products", line.productId))!;
    if (line.quantity < 1 || product.stock < line.quantity)
      throw new ConvexError({ code: "OUT_OF_STOCK", message: `Only ${product.stock} of ${product.name} left.` });
    await ctx.db.patch("products", product._id, { stock: product.stock - line.quantity });
  }
}

/** Puts each line's quantity back. */
export async function releaseStock(ctx: MutationCtx, lines: Doc<"orders">["lines"]) {
  for (const line of lines) {
    const product = await ctx.db.get("products", line.productId);
    if (product) await ctx.db.patch("products", product._id, { stock: product.stock + line.quantity });
  }
}
