import { v } from "convex/values";
import { defineMachine } from "../machines";
import { payment } from "./payment";
import { releaseStock } from "./stock";

// An order's fulfillment, on `orders.fulfillmentState`, next to its payment
// (payment.ts) on the same row. "Shipping requires payment to be captured"
// is a guard that reads `row.paymentState`: same row, so no extra read, and
// `inspect` gives the reason.

export const fulfillment = defineMachine(
  {
    name: "fulfillment",
    table: "orders",
    field: "fulfillmentState",
    initial: "unfulfilled",
    events: {
      // From the warehouse and the carrier.
      public: {
        PACK: {},
        SHIP: { carrier: v.string(), trackingNumber: v.string() },
        DELIVERED: {},
        RETURN_RECEIVED: {},
      },
      payment: { ORDER_CANCELLED: {} },
    },
    guards: {
      windowClosed: "The customer can still cancel for free. Pack it once the 30-minute window has closed.",
      paymentCaptured: "The payment hasn't been captured, so it can't ship yet.",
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
          RETURN_RECEIVED: { to: "returned", effect: "receiveReturn", sends: "payment.RETURNED", label: "Return received" },
        },
      },
      returned: { label: "Returned" },
      cancelled: { label: "Cancelled" },
    },
  },
  {
    guards: {
      windowClosed: (_ctx, { row }) => row.paymentState.kind === "capturing" || row.paymentState.kind === "captured",
      paymentCaptured: (_ctx, { row }) => row.paymentState.kind === "captured",
    },
    effects: {
      pack: async () => ({ packedAt: Date.now() }),
      ship: async (_ctx, { event }) => ({
        carrier: event.carrier,
        trackingNumber: event.trackingNumber,
        shippedAt: Date.now(),
      }),
      deliver: async (_ctx, { state }) => ({ trackingNumber: state.trackingNumber, deliveredAt: Date.now() }),
      // Restocks, and the payment refunds.
      receiveReturn: async (ctx, { id, row, state, send }) => {
        await releaseStock(ctx, row.lines);
        send(payment, id, { type: "RETURNED" });
        return { trackingNumber: state.trackingNumber, returnedAt: Date.now() };
      },
      cancel: async () => ({ cancelledAt: Date.now() }),
    },
  },
);
