import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { PERIOD_MS } from "./subscription";

// A stand-in for the payment provider retrying an invoice. A real app calls
// its API here, and the answer comes back as a webhook. Accounts starting
// "broke" never pay.
export const retryInvoice = internalAction({
  args: {
    subscriptionId: v.id("subscriptions"),
    accountId: v.string(),
    invoiceId: v.string(),
    retry: v.number(),
  },
  handler: async (ctx, { subscriptionId, accountId, invoiceId, retry }) => {
    const now = Date.now();
    await ctx.runMutation(internal.subscription.subscriptions.providerEvent, {
      subscriptionId,
      eventId: `evt_${invoiceId}_retry_${retry}`,
      event: accountId.startsWith("broke")
        ? { type: "PAYMENT_FAILED", occurredAt: now, invoiceId }
        : { type: "RENEWED", occurredAt: now, periodStart: now, periodEnd: now + PERIOD_MS },
    });
  },
});
