import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import { internal } from "../_generated/api";
import { signedInAs } from "../lib/auth";
import schema from "../schema";
import { releaseStock, takeStock } from "./stock";

// An order's payment, on `orders.paymentState`. Its sibling on the same row
// is the fulfillment (fulfillment.ts): both are born by the customer's PLACE,
// and they tell each other with declared links to the row's own ID. The
// payment's start takes the stock, so any code that places an order does.
//
// The provider's calls (capture, refund, void) can't run in a step: a step is
// a mutation. So an effect schedules an action (provider.ts), the state says
// the call is in flight (`capturing`, `refunding`), and the provider's answer
// comes back as a server event, through an internal endpoint that drops a
// redelivery by the provider's event ID (orders.ts).

export const WINDOW_MS = 30 * 60 * 1000;

// Manual cancellation and decline must cancel fulfillment atomically.
const cancelled = [{ machine: "fulfillment", event: "ORDER_CANCELLED", onRefused: "rollback" }] as const;
// Expiry has no caller to receive a refusal: finish it and audit any mismatch.
const expired = [{ machine: "fulfillment", event: "ORDER_CANCELLED", onRefused: "ignore" }] as const;
const cancellable = { CANCEL: { to: "voided", effect: "cancelFree", sends: cancelled } } as const;

export const payment = defineMachine(
  schema,
  {
    name: "payment",
    table: "orders",
    labels: {
      PLACE: "Place",
      CANCEL: "Cancel",
      AUTHORISED: "Authorised",
      NEVER_PAID: "Never paid",
      WINDOW_CLOSED: "Window closes",
      CAPTURED: "Captured",
      CAPTURE_FAILED: "Declined",
      RETURNED: "Goods returned",
      REFUNDED: "Refunded",
    },
    field: "paymentState",
    callers: { customer: "Only the customer who placed the order can do that." },
    events: {
      customer: { PLACE: {}, CANCEL: {} },
      // From the provider (webhooks, or the action's own result), with send.
      server: {
        AUTHORISED: { authorisationId: v.string() },
        CAPTURED: { chargeId: v.string() },
        CAPTURE_FAILED: { reason: v.string() },
        REFUNDED: {},
      },
      fulfillment: { RETURNED: {} },
    },

    states: {
      start: { on: { PLACE: { to: "awaiting", effect: "reserve" } } },
      awaiting: {
        label: "Awaiting payment",
        timers: { NEVER_PAID: { after: WINDOW_MS } },
        on: {
          AUTHORISED: { to: "authorised", effect: "hold" },
          NEVER_PAID: { to: "voided", effect: "expireUnpaid", sends: expired },
          ...cancellable,
        },
      },
      authorised: {
        label: "Authorised",
        // The free window: leaving `authorised` drops the capture.
        timers: { WINDOW_CLOSED: { after: WINDOW_MS } },
        on: {
          WINDOW_CLOSED: { to: "capturing", effect: "requestCapture" },
          ...cancellable,
        },
      },
      capturing: {
        label: "Capturing",
        on: {
          CAPTURED: { to: "captured", effect: "recordCapture" },
          CAPTURE_FAILED: { to: "voided", effect: "decline", sends: cancelled },
        },
      },
      captured: {
        label: "Captured",
        on: { RETURNED: { to: "refunding", effect: "requestRefund" } },
      },
      refunding: {
        label: "Refunding",
        on: { REFUNDED: { to: "refunded", effect: "recordRefund" } },
      },
      refunded: { label: "Refunded" },
      voided: { label: "Voided" },
    },
  },
  {
    callers: { customer: signedInAs("customerId") },
    effects: {
      reserve: async (ctx, { row }) => {
        await takeStock(ctx, row.lines);
        return { kind: "awaiting" };
      },
      hold: async (_ctx, { event }) => ({ kind: "authorised", authorisationId: event.authorisationId }),
      requestCapture: async (ctx, { id, state }) => {
        await ctx.scheduler.runAfter(0, internal.order.provider.capture, { orderId: id, authorisationId: state.authorisationId });
        return { kind: "capturing", authorisationId: state.authorisationId };
      },
      recordCapture: async (_ctx, { event }) => ({ kind: "captured", chargeId: event.chargeId, capturedAt: Date.now() }),
      requestRefund: async (ctx, { id, state }) => {
        await ctx.scheduler.runAfter(0, internal.order.provider.refund, { orderId: id, chargeId: state.chargeId });
        return { kind: "refunding", chargeId: state.chargeId };
      },
      recordRefund: async (_ctx, { state }) => ({ kind: "refunded", chargeId: state.chargeId, refundedAt: Date.now() }),
      // The three ways to void put the stock back. The library tells the fulfillment.
      cancelFree: async (ctx, { id, row, state }) => {
        await releaseStock(ctx, row.lines);
        if (state.kind === "authorised")
          await ctx.scheduler.runAfter(0, internal.order.provider.release, {
            orderId: id,
            authorisationId: state.authorisationId,
          });
        return { kind: "voided", reason: "cancelled", voidedAt: Date.now() };
      },
      expireUnpaid: async (ctx, { row }) => {
        await releaseStock(ctx, row.lines);
        return { kind: "voided", reason: "unpaid", voidedAt: Date.now() };
      },
      decline: async (ctx, { row }) => {
        await releaseStock(ctx, row.lines);
        return { kind: "voided", reason: "declined", voidedAt: Date.now() };
      },
    },
    // The fulfillment is on the same row.
    links: { "fulfillment.ORDER_CANCELLED": { targets: ({ id }) => id } },
  },
);
