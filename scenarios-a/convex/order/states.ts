import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// An order's two machines, as two union fields on the same row. The payment
// and the fulfilment move on their own, and each member holds only that
// state's data. The order's lines and total are plain app data next to them,
// and stock is plain app data on `products`.

// The money. The provider reports every step after `awaiting`, apart from
// the two timers and the customer's cancel.
export const orderPayment = v.union(
  // Placed, its stock held, waiting for the card. Unpaid after 30 minutes,
  // it gives the stock back.
  v.object({ status: v.literal("awaiting"), timer: machineTimer }),
  // Authorised, nothing taken yet. Until this timer fires, the customer can
  // cancel free of charge.
  v.object({
    status: v.literal("authorised"),
    authorisationId: v.string(),
    timer: machineTimer,
  }),
  // The window closed. The capture is with the provider.
  v.object({ status: v.literal("capturing"), authorisationId: v.string() }),
  v.object({ status: v.literal("captured"), chargeId: v.string(), capturedAt: v.number() }),
  // The goods came back. The refund is with the provider.
  v.object({ status: v.literal("refunding"), chargeId: v.string() }),
  v.object({ status: v.literal("refunded"), chargeId: v.string(), refundedAt: v.number() }),
  // No money moved: cancelled in the window, never paid, or declined at capture.
  v.object({
    status: v.literal("voided"),
    reason: v.union(v.literal("cancelled"), v.literal("unpaid"), v.literal("declined")),
    voidedAt: v.number(),
  }),
);

// The goods. Shipping needs the payment captured, which is a guard that
// reads the payment's field on the same row.
export const orderFulfilment = v.union(
  v.object({ status: v.literal("unfulfilled") }),
  v.object({ status: v.literal("packed"), packedAt: v.number() }),
  v.object({
    status: v.literal("shipped"),
    carrier: v.string(),
    trackingNumber: v.string(),
    shippedAt: v.number(),
  }),
  v.object({ status: v.literal("delivered"), trackingNumber: v.string(), deliveredAt: v.number() }),
  v.object({ status: v.literal("returned"), trackingNumber: v.string(), returnedAt: v.number() }),
  v.object({ status: v.literal("cancelled"), cancelledAt: v.number() }),
);

export const orderLine = v.object({
  productId: v.id("products"),
  quantity: v.number(),
  price: v.number(),
});
