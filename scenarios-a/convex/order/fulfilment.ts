import { v } from "convex/values";
import { defineMachine } from "../machines";
import { releaseStock } from "./stock";

// An order's fulfilment, on `orders.fulfilment`, next to its payment
// (payment.ts) on the same row. "Shipping requires payment to be captured"
// is a guard that reads `row.payment`: same row, so no extra read, and
// `inspect` gives the reason.

export const fulfilment = defineMachine({
  id: "fulfilment",
  name: "Order fulfilment",
  description: "Packed once the cancellation window has closed, shipped once the money is in.",
  table: "orders",
  field: "fulfilment",
  rev: "fulfilmentRev",
  initial: "unfulfilled",

  // From the warehouse and the carrier.
  events: {
    PACK: {},
    SHIP: { carrier: v.string(), trackingNumber: v.string() },
    DELIVERED: {},
    RETURN_RECEIVED: {},
  },
  receives: { ORDER_CANCELLED: { from: "payment" } },

  guards: {
    windowClosed: {
      description: "The customer can still cancel for free. Pack it once the 30-minute window has closed.",
    },
    paymentCaptured: { description: "The payment hasn't been captured, so it can't ship yet." },
  },
  effects: {
    pack: { returns: "packed", description: "Notes when it was packed." },
    ship: { returns: "shipped", description: "Keeps the carrier and tracking number." },
    deliver: { returns: "delivered", description: "Notes the delivery." },
    receiveReturn: { returns: "returned", description: "Puts the goods back in stock." },
    cancel: { returns: "cancelled", description: "Notes the cancellation. The payment put the stock back." },
  },

  groups: {
    notShipped: {
      label: "Not shipped",
      states: ["unfulfilled", "packed"],
      on: { ORDER_CANCELLED: { to: "cancelled", effect: "cancel", label: "Order cancelled" } },
    },
  },

  states: {
    unfulfilled: {
      label: "Unfulfilled",
      on: { PACK: { to: "packed", guard: "windowClosed", effect: "pack", label: "Pack" } },
    },
    packed: {
      label: "Packed",
      on: { SHIP: { to: "shipped", guard: "paymentCaptured", effect: "ship", label: "Ship" } },
    },
    shipped: {
      label: "Shipped",
      on: { DELIVERED: { to: "delivered", effect: "deliver", label: "Delivered" } },
    },
    delivered: {
      label: "Delivered",
      on: {
        RETURN_RECEIVED: {
          to: "returned",
          effect: "receiveReturn",
          sends: { machine: "payment", event: "RETURNED", to: "_id" },
          label: "Return received",
          note: "refunds",
        },
      },
    },
    returned: { label: "Returned", final: true },
    cancelled: { label: "Cancelled", final: true },
  },
}).implement({
  guards: {
    windowClosed: (_ctx, { row }) => row.payment.status === "capturing" || row.payment.status === "captured",
    paymentCaptured: (_ctx, { row }) => row.payment.status === "captured",
  },
  effects: {
    pack: async () => ({ packedAt: Date.now() }),
    ship: async (_ctx, { event }) => ({
      carrier: event.carrier,
      trackingNumber: event.trackingNumber,
      shippedAt: Date.now(),
    }),
    deliver: async (_ctx, { state }) => ({ trackingNumber: state.trackingNumber, deliveredAt: Date.now() }),
    receiveReturn: async (ctx, { row, state }) => {
      await releaseStock(ctx, row.lines);
      return { trackingNumber: state.trackingNumber, returnedAt: Date.now() };
    },
    cancel: async () => ({ cancelledAt: Date.now() }),
  },
});
