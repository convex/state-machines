import { v } from "convex/values";
import { defineMachine } from "@convex-dev/state-machines";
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
    field: "fulfillmentState",
    description: "The goods side of an order: the warehouse packs it once the free cancellation window has closed, ships it once it's paid for, and takes it back if it's returned.",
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
      start: { on: { PLACE: { to: "unfulfilled", description: "The customer places an order; nothing has been done with the goods yet." } } },
      unfulfilled: {
        description: "The order is waiting for the warehouse; it can't be packed while the customer can still cancel for free.",
        on: {
          PACK: { to: "packed", guard: "windowClosed", effect: "pack", description: "The warehouse packs the order, allowed only once the free cancellation window has closed." },
          ORDER_CANCELLED: { to: "cancelled", effect: "cancel", description: "The payment side called the order off (cancelled, unpaid or declined), so there is nothing to pack." },
        },
      },
      packed: {
        description: "The order is packed and waiting to go out; it can't ship until the money has been taken.",
        on: {
          SHIP: { to: "shipped", guard: "paymentCaptured", effect: "ship", description: "The warehouse hands the parcel to a carrier, allowed only once the payment has been taken." },
          ORDER_CANCELLED: { to: "cancelled", effect: "cancel", description: "The charge was declined, so the packed order is called off and won't ship." },
        },
      },
      shipped: {
        description: "The parcel is with the carrier, on its way to the customer.",
        on: { DELIVERED: { to: "delivered", effect: "deliver", description: "The carrier reports the parcel delivered." } },
      },
      delivered: {
        description: "The customer has the goods; they can still send them back.",
        on: {
          RETURN_RECEIVED: {
            to: "returned",
            effect: "receiveReturn",
            sends: [{ machine: "payment", event: "RETURNED", onRefused: "rollback" }],
            description: "The warehouse receives the goods back; they go back into stock and the customer is refunded.",
          },
        },
      },
      returned: { description: "The goods came back and are in stock again; the refund is handled by the payment." },
      cancelled: { description: "The order was called off before it shipped; nothing was sent." },
    },
  },
  {
    callers: { customer: signedInAs("customerId"), warehouse: hasRole("warehouse") },
    guards: {
      windowClosed: (_ctx, { row }) => row.paymentState.kind === "capturing" || row.paymentState.kind === "capture_review" || row.paymentState.kind === "captured",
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
    links: { "payment.RETURNED": ({ id }) => id },
  },
);
