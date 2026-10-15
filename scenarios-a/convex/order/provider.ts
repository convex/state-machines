import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";

// A stand-in for the payment provider's API. A real app calls it here, with
// the order's ID as the idempotency key, and reports the answer as the
// provider's event, under the provider's event ID so a retry runs once.
// Authorisations starting "declined" fail at capture, and ones starting
// "slow" get no answer, so a test can send it.

export const capture = internalAction({
  args: { orderId: v.id("orders"), authorisationId: v.string() },
  handler: async (ctx, { orderId, authorisationId }) => {
    if (authorisationId.startsWith("slow")) return;
    const declined = authorisationId.startsWith("declined");
    await ctx.runMutation(internal.order.orders.providerEvent, {
      orderId,
      eventId: `evt_capture_${orderId}`,
      event: declined
        ? { type: "CAPTURE_FAILED", reason: "card_declined" }
        : { type: "CAPTURED", chargeId: `ch_${authorisationId}` },
    });
  },
});

export const refund = internalAction({
  args: { orderId: v.id("orders"), chargeId: v.string() },
  handler: async (ctx, { orderId }) => {
    await ctx.runMutation(internal.order.orders.providerEvent, {
      orderId,
      eventId: `evt_refund_${orderId}`,
      event: { type: "REFUNDED" },
    });
  },
});

// Releasing a hold has no answer the machine waits for: the order is voided.
export const release = internalAction({
  args: { orderId: v.id("orders"), authorisationId: v.string() },
  handler: async () => {},
});
