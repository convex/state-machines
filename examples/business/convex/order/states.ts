import { v } from "convex/values";

// An order's two machines, as two unions on the same row: `paymentState` and
// `fulfillmentState`. They move on their own, and each member holds only that
// state's data, the payment's timers' deadlines included. The order's lines
// and total are plain app data next to them, and stock is plain app data on
// `products`.

// The payment keeps its operation key until the provider answers.
export const paymentState = v.union(
  // Placed, its stock held, waiting for the card. Unpaid by `payBy`, 30
  // minutes on, it gives the stock back.
  v.object({ kind: v.literal("awaiting"), payBy: v.number() }),
  // Authorised, nothing taken yet. Until `windowClosesAt`, 30 minutes on, the
  // customer can cancel free of charge.
  v.object({ kind: v.literal("authorised"), authorisationId: v.string(), windowClosesAt: v.number() }),
  // The window closed. The capture is with the provider.
  v.object({ kind: v.literal("capturing"), authorisationId: v.string(), opId: v.string(), reconcileAt: v.number() }),
  v.object({ kind: v.literal("capture_review"), authorisationId: v.string(), opId: v.string() }),
  v.object({ kind: v.literal("captured"), chargeId: v.string(), capturedAt: v.number() }),
  // The goods came back. The refund is with the provider.
  v.object({ kind: v.literal("refunding"), chargeId: v.string(), opId: v.string(), reconcileAt: v.number() }),
  v.object({ kind: v.literal("refund_review"), chargeId: v.string(), opId: v.string() }),
  v.object({ kind: v.literal("refunded"), chargeId: v.string(), refundedAt: v.number() }),
  // No money moved: cancelled in the window, never paid, or declined at capture.
  v.object({
    kind: v.literal("voided"),
    reason: v.union(v.literal("cancelled"), v.literal("unpaid"), v.literal("declined")),
    voidedAt: v.number(),
  }),
);

// The goods. Shipping needs the payment captured, which is a guard that
// reads the payment's field on the same row.
export const fulfillmentState = v.union(
  v.object({ kind: v.literal("unfulfilled") }),
  v.object({ kind: v.literal("packed"), packedAt: v.number() }),
  v.object({
    kind: v.literal("shipped"),
    carrier: v.string(),
    trackingNumber: v.string(),
    shippedAt: v.number(),
  }),
  v.object({ kind: v.literal("delivered"), trackingNumber: v.string(), deliveredAt: v.number() }),
  v.object({ kind: v.literal("returned"), trackingNumber: v.string(), returnedAt: v.number() }),
  v.object({ kind: v.literal("cancelled"), cancelledAt: v.number() }),
);

export const orderLine = v.object({
  productId: v.id("products"),
  quantity: v.number(),
  price: v.number(),
});
