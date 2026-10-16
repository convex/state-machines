import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import { hasRole, signedInAs } from "../lib/auth";
import schema from "../schema";
import { releaseStock } from "./stock";

// An order's fulfillment, on `orders.fulfillmentState`, next to its payment
// (payment.ts) on the same row. "Shipping requires payment to be captured"
// is a guard that reads `row.paymentState`: same row, so no extra read, and
// `inspect` gives the reason. The warehouse is a role, from a `roles` claim.
//
// A row is born by one event that every machine on it takes, so the
// fulfillment declares the customer's PLACE, and the customer's role, to
// start `unfulfilled`.

export const fulfillment = defineMachine(
  schema,
  {
    name: "fulfillment",
    table: "orders",
    labels: {
      PLACE: "Place",
      PACK: "Pack",
      SHIP: "Ship",
      ORDER_CANCELLED: "Order cancelled",
      DELIVERED: "Delivered",
      RETURN_RECEIVED: "Return received",
    },
    field: "fulfillmentState",
    callers: {
      customer: "Only the customer who placed the order can do that.",
      warehouse: "Only the warehouse can do that.",
    },
    events: {
      customer: { PLACE: {} },
      // From the warehouse and the carrier.
      warehouse: {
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

    states: {
      start: { on: { PLACE: { to: "unfulfilled" } } },
      unfulfilled: {
        label: "Unfulfilled",
        on: {
          PACK: { to: "packed", guard: "windowClosed", effect: "pack" },
          ORDER_CANCELLED: { to: "cancelled", effect: "cancel" },
        },
      },
      packed: {
        label: "Packed",
        on: {
          SHIP: { to: "shipped", guard: "paymentCaptured", effect: "ship" },
          ORDER_CANCELLED: { to: "cancelled", effect: "cancel" },
        },
      },
      shipped: {
        label: "Shipped",
        on: { DELIVERED: { to: "delivered", effect: "deliver" } },
      },
      delivered: {
        label: "Delivered",
        on: {
          RETURN_RECEIVED: {
            to: "returned",
            effect: "receiveReturn",
            sends: [{ machine: "payment", event: "RETURNED", onRefused: "rollback" }],
          },
        },
      },
      returned: { label: "Returned" },
      cancelled: { label: "Cancelled" },
    },
  },
  {
    callers: { customer: signedInAs("customerId"), warehouse: hasRole("warehouse") },
    guards: {
      windowClosed: (_ctx, { row }) => row.paymentState.kind === "capturing" || row.paymentState.kind === "captured",
      paymentCaptured: (_ctx, { row }) => row.paymentState.kind === "captured",
    },
    effects: {
      pack: async () => ({ kind: "packed", packedAt: Date.now() }),
      ship: async (_ctx, { event }) => ({
        kind: "shipped",
        carrier: event.carrier,
        trackingNumber: event.trackingNumber,
        shippedAt: Date.now(),
      }),
      deliver: async (_ctx, { state }) => ({ kind: "delivered", trackingNumber: state.trackingNumber, deliveredAt: Date.now() }),
      // Restocks. The library tells the payment, which refunds.
      receiveReturn: async (ctx, { row, state }) => {
        await releaseStock(ctx, row.lines);
        return { kind: "returned", trackingNumber: state.trackingNumber, returnedAt: Date.now() };
      },
      cancel: async () => ({ kind: "cancelled", cancelledAt: Date.now() }),
    },
    // The payment is on the same row.
    links: { "payment.RETURNED": { targets: ({ id }) => id } },
  },
);
