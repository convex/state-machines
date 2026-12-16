import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { internalMutation } from "../functions";
import { findReceipt } from "../lib/webhooks";
import { PERIOD_MS, subscription } from "./subscription";

const operation = { subscriptionId: v.id("subscriptions"), opId: v.string() };

// One key per scheduled retry. Replaying the action for that retry must
// preserve the original outcome and billing period.
export const processInvoice = internalMutation({
  args: operation,
  handler: async (ctx, { subscriptionId, opId }) => {
    if (await findReceipt(ctx, opId)) return;
    const row = await ctx.db.get("subscriptions", subscriptionId);
    if (!row || !("opId" in row.state) || row.state.opId !== opId) return;
    if (row.accountId.startsWith("slow")) return;
    const outcome = row.accountId.startsWith("broke") ? "declined" : "paid";
    await ctx.db.insert("providerReceipts", { opId, occurredAt: Date.now(), outcome });
    if (row.state.kind === "charge_review")
      await subscription.send(ctx, subscriptionId, { type: "RECEIPT_READY", opId });
  },
});

// A callback may arrive during another retry of the very same invoice.
// Check its key and apply the result in the same mutation.
export const finishInvoice = internalMutation({
  args: operation,
  handler: async (ctx, { subscriptionId, opId }) => {
    const state = (await ctx.db.get("subscriptions", subscriptionId))?.state;
    if (!state || (state.kind !== "charging" && state.kind !== "charge_review") || state.opId !== opId) return;
    const receipt = await findReceipt(ctx, opId);
    if (!receipt) return;
    const { occurredAt, outcome } = receipt;
    if (outcome === "declined") {
      await subscription.send(ctx, subscriptionId, { type: "PAYMENT_FAILED", opId, occurredAt, invoiceId: state.invoiceId });
    } else if (outcome === "paid") {
      await subscription.send(ctx, subscriptionId, { type: "RENEWED", invoiceId: state.invoiceId, opId, occurredAt, periodStart: occurredAt, periodEnd: occurredAt + PERIOD_MS });
    }
  },
});

export const retryInvoice = internalAction({
  args: operation,
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.subscription.provider.processInvoice, args);
    await ctx.runMutation(internal.subscription.provider.finishInvoice, args);
  },
});
