import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { internalMutation } from "../functions";
import { findReceipt } from "../lib/webhooks";
import { payment } from "./payment";

const operation = { orderId: v.id("orders"), opId: v.string() };

// This mutation stands in for the remote provider. Its receipt survives a
// crash between the API call and delivery of the answer. A replay with the
// same key can only look up the original result.
export const processPayment = internalMutation({
  args: operation,
  handler: async (ctx, { orderId, opId }) => {
    if (await findReceipt(ctx, opId)) return;
    const state = (await ctx.db.get("orders", orderId))?.paymentState;
    if (!state || !("opId" in state) || state.opId !== opId) return;
    if ("authorisationId" in state && state.authorisationId.startsWith("slow")) return;
    const outcome = "chargeId" in state ? "refunded" : state.authorisationId.startsWith("declined") ? "declined" : "paid";
    await ctx.db.insert("providerReceipts", { opId, occurredAt: Date.now(), outcome });
    // If the action started after the deadline, protect its callback too.
    if (state.kind === "capture_review" || state.kind === "refund_review")
      await payment.send(ctx, orderId, { type: "RECEIPT_READY", opId });
  },
});

// The deadline checks the same receipt independently of this callback.
// A late answer can't undo a webhook that already settled the order.
export const finishPayment = internalMutation({
  args: operation,
  handler: async (ctx, { orderId, opId }) => {
    const state = (await ctx.db.get("orders", orderId))?.paymentState;
    if (!state || !("opId" in state) || state.opId !== opId) return;
    const receipt = await findReceipt(ctx, opId);
    if (!receipt) return;
    if (state.kind === "refunding" || state.kind === "refund_review") {
      if (receipt.outcome === "refunded") await payment.send(ctx, orderId, { type: "REFUNDED" });
    } else if (receipt.outcome === "paid") {
      await payment.send(ctx, orderId, { type: "CAPTURED", chargeId: `ch_${state.authorisationId}` });
    } else if (receipt.outcome === "declined") {
      await payment.send(ctx, orderId, { type: "CAPTURE_FAILED", reason: "card_declined" });
    }
  },
});

export const runPayment = internalAction({
  args: operation,
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.order.provider.processPayment, args);
    await ctx.runMutation(internal.order.provider.finishPayment, args);
  },
});

// The stand-in can release the hold in the cancellation transaction.
export const release = internalMutation({
  args: { orderId: v.id("orders"), authorisationId: v.string() },
  handler: async (ctx, { orderId, authorisationId }) => {
    const opId = `release:${orderId}:${authorisationId}`;
    if (!(await findReceipt(ctx, opId)))
      await ctx.db.insert("providerReceipts", { opId, occurredAt: Date.now(), outcome: "released" });
  },
});
