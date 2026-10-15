import { v } from "convex/values";
import { internal } from "../_generated/api";
import { defineMachine } from "../machines";
import { releaseStock } from "./stock";

// An order's payment, on `orders.payment`. Its sibling on the same row is the
// fulfilment (fulfilment.ts). They're told about each other with declared
// links whose target is the row itself (`to: "_id"`), and the fulfilment's
// guards read this machine's field straight off the row.
//
// The provider's calls (capture, refund, void) can't run in a step: a step is
// a mutation. So an effect schedules an action (provider.ts), the state says
// the call is in flight (`capturing`, `refunding`), and the provider's answer
// comes back as an event, deduplicated by its event ID.

export const WINDOW_MS = 30 * 60 * 1000;
const cancelFulfilment = { machine: "fulfilment", event: "ORDER_CANCELLED", to: "_id" } as const;

export const payment = defineMachine({
  id: "payment",
  name: "Order payment",
  description: "Authorised at checkout, captured once the free cancellation window closes.",
  table: "orders",
  field: "payment",
  rev: "paymentRev",
  initial: "awaiting",

  events: {
    // From the provider (webhooks, or the action's own result).
    AUTHORISED: { authorisationId: v.string() },
    CAPTURED: { chargeId: v.string() },
    CAPTURE_FAILED: { reason: v.string() },
    REFUNDED: {},
    // From the customer.
    CANCEL: {},
  },
  receives: { RETURNED: { from: "fulfilment" } },

  effects: {
    hold: { returns: "authorised", description: "Keeps the authorisation. The free cancellation window starts." },
    requestCapture: { returns: "capturing", description: "Asks the provider to take the money." },
    recordCapture: { returns: "captured", description: "Notes the charge." },
    requestRefund: { returns: "refunding", description: "Asks the provider for a refund." },
    recordRefund: { returns: "refunded", description: "Notes the refund." },
    cancelFree: { returns: "voided", description: "Puts the stock back and releases any hold." },
    expireUnpaid: { returns: "voided", description: "Puts the stock back." },
    decline: { returns: "voided", description: "Puts the stock back." },
  },

  groups: {
    cancellable: {
      label: "Free to cancel",
      states: ["awaiting", "authorised"],
      on: {
        CANCEL: { to: "voided", effect: "cancelFree", sends: cancelFulfilment, label: "Cancel" },
      },
    },
  },

  states: {
    awaiting: {
      label: "Awaiting payment",
      after: {
        ms: WINDOW_MS,
        to: "voided",
        effect: "expireUnpaid",
        sends: cancelFulfilment,
        label: "Never paid",
      },
      on: { AUTHORISED: { to: "authorised", effect: "hold", label: "Authorised" } },
    },
    authorised: {
      label: "Authorised",
      description: "The customer can still cancel for free.",
      after: { ms: WINDOW_MS, to: "capturing", effect: "requestCapture", label: "Window closes" },
    },
    capturing: {
      label: "Capturing",
      on: {
        CAPTURED: { to: "captured", effect: "recordCapture", label: "Captured" },
        CAPTURE_FAILED: { to: "voided", effect: "decline", sends: cancelFulfilment, label: "Declined" },
      },
    },
    captured: {
      label: "Captured",
      on: { RETURNED: { to: "refunding", effect: "requestRefund", label: "Goods returned" } },
    },
    refunding: {
      label: "Refunding",
      on: { REFUNDED: { to: "refunded", effect: "recordRefund", label: "Refunded" } },
    },
    refunded: { label: "Refunded", final: true },
    voided: { label: "Voided", description: "No money moved.", final: true },
  },
}).implement({
  effects: {
    hold: async (_ctx, { event }) => ({ authorisationId: event.authorisationId }),
    requestCapture: async (ctx, { id, state }) => {
      await ctx.scheduler.runAfter(0, internal.order.provider.capture, {
        orderId: id,
        authorisationId: state.authorisationId,
      });
      return { authorisationId: state.authorisationId };
    },
    recordCapture: async (_ctx, { event }) => ({ chargeId: event.chargeId, capturedAt: Date.now() }),
    requestRefund: async (ctx, { id, state }) => {
      await ctx.scheduler.runAfter(0, internal.order.provider.refund, { orderId: id, chargeId: state.chargeId });
      return { chargeId: state.chargeId };
    },
    recordRefund: async (_ctx, { state }) => ({ chargeId: state.chargeId, refundedAt: Date.now() }),
    cancelFree: async (ctx, { id, row, state }) => {
      await releaseStock(ctx, row.lines);
      if (state.status === "authorised")
        await ctx.scheduler.runAfter(0, internal.order.provider.release, {
          orderId: id,
          authorisationId: state.authorisationId,
        });
      return { reason: "cancelled" as const, voidedAt: Date.now() };
    },
    expireUnpaid: async (ctx, { row }) => {
      await releaseStock(ctx, row.lines);
      return { reason: "unpaid" as const, voidedAt: Date.now() };
    },
    decline: async (ctx, { row }) => {
      await releaseStock(ctx, row.lines);
      return { reason: "declined" as const, voidedAt: Date.now() };
    },
  },
  // Receipts for the provider's event IDs: a webhook delivered twice runs once.
  history: { keep: 100 },
});
