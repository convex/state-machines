import { v } from "convex/values";
import { defineMachine } from "@convex-dev/state-machines";
import { internal } from "../_generated/api";
import { signedInAs } from "../lib/auth";
import { findReceipt, RECONCILE_MS } from "../lib/webhooks";
import schema from "../schema";
import { releaseStock, takeStock } from "./stock";

// An order's payment, on `orders.paymentState`. Its sibling on the same row
// is the fulfillment (fulfillment.ts): both are born by the customer's PLACE,
// and they tell each other with declared links to the row's own ID. The
// payment's start takes the stock, so any code that places an order does.
//
// Jobs schedule the provider calls after the links succeed. A deadline
// checks the receipt if the answer never reaches the machine.

export const WINDOW_MS = 30 * 60 * 1000;

// Manual cancellation and a decline callback must cancel fulfillment atomically.
const cancelled = [{ machine: "fulfillment", event: "ORDER_CANCELLED", onRefused: "rollback" }] as const;
// A timer has no caller to receive a refusal: finish it and audit any mismatch.
const timerCancellation = [{ machine: "fulfillment", event: "ORDER_CANCELLED", onRefused: "ignore" }] as const;
const cancellable = { CANCEL: { to: "voided", effect: "cancelFree", job: "releaseHold", sends: cancelled, description: "The customer cancels before any money is taken; the stock goes back on the shelf, any card hold is released, and the order won't be sent." } } as const;

const captureReplies = {
  CAPTURED: { to: "captured", effect: "recordCapture", description: "The provider confirms the money has been taken." },
  CAPTURE_FAILED: { to: "voided", effect: "decline", sends: cancelled, description: "The provider declines the charge; the order is called off, its stock goes back, and it won't be sent." },
} as const;

const refundReplies = { REFUNDED: { to: "refunded", effect: "recordRefund", description: "The provider confirms the customer has their money back." } } as const;

export const payment = defineMachine(
  schema,
  {
    name: "payment",
    table: "orders",
    field: "paymentState",
    description: "The money side of an order: the card is authorised, held for a free cancellation window, then charged, and refunded if the goods come back.",
    callers: { customer: "Only the customer who placed the order can do that." },
    guards: {
      matchingKey: "This receipt belongs to another operation.",
      paid: "The provider has no successful charge for this operation.",
      declined: "The provider has no decline for this operation.",
      refunded: "The provider has no refund for this operation.",
    },
    events: {
      customer: { PLACE: {}, CANCEL: {} },
      // From the provider (webhooks, or the action's own result), with send.
      server: {
        RECEIPT_READY: { opId: v.string() },
        AUTHORISED: { authorisationId: v.string() },
        CAPTURED: { chargeId: v.string() },
        CAPTURE_FAILED: { reason: v.string() },
        REFUNDED: {},
      },
      fulfillment: { RETURNED: {} },
    },

    states: {
      start: { on: { PLACE: { to: "awaiting", effect: "reserve", description: "The customer places an order; its stock is set aside while we wait for the card." } } },
      awaiting: {
        description: "The order is placed and its stock held, waiting for the card to be authorised; it has 30 minutes.",
        timers: { NEVER_PAID: { at: "payBy", after: WINDOW_MS, description: "30 minutes have passed and the card was never authorised." } },
        on: {
          AUTHORISED: { to: "authorised", effect: "hold", description: "The payment provider authorises the card; the money is held but not yet taken." },
          NEVER_PAID: { to: "voided", effect: "expireUnpaid", sends: timerCancellation, description: "Nobody paid in time, so the order lapses, its stock goes back, and the order won't be sent." },
          ...cancellable,
        },
      },
      authorised: {
        description: "The card is authorised but nothing has been taken yet; for 30 minutes the customer can still cancel free of charge.",
        // The free window: leaving `authorised` drops the capture.
        timers: { WINDOW_CLOSED: { at: "windowClosesAt", after: WINDOW_MS, description: "The 30-minute free cancellation window has closed." } },
        on: {
          WINDOW_CLOSED: { to: "capturing", effect: "requestCapture", job: "capture", description: "The window is over, so we ask the provider to take the money." },
          ...cancellable,
        },
      },
      capturing: {
        description: "We have asked the payment provider to take the money and are waiting for its answer.",
        timers: { CHECK_CAPTURE: { at: "reconcileAt", after: RECONCILE_MS, description: "Five minutes have passed without a capture result." } },
        on: {
          CHECK_CAPTURE: [
            { ...captureReplies.CAPTURED, guard: "paid" },
            { ...captureReplies.CAPTURE_FAILED, guard: "declined", sends: timerCancellation },
            { to: "capture_review", effect: "reviewCapture", description: "The capture result is unknown. Hold the stock for review." },
          ],
          ...captureReplies,
        },
      },
      capture_review: {
        description: "Check the capture with the provider. If the receipt is missing, staff must follow up.",
        on: {
          ...captureReplies,
          RECEIPT_READY: { to: "capturing", guard: "matchingKey", effect: "requestCapture", description: "The delayed receipt is available. Restart the check without charging again." },
        },
      },
      captured: {
        description: "The customer has paid; the money is ours unless the goods come back.",
        on: { RETURNED: { to: "refunding", effect: "requestRefund", job: "refund", description: "The warehouse has received the goods back, so we ask the provider to refund the customer." } },
      },
      refunding: {
        description: "The goods came back and the refund is with the payment provider.",
        timers: { CHECK_REFUND: { at: "reconcileAt", after: RECONCILE_MS, description: "Five minutes have passed without a refund result." } },
        on: {
          CHECK_REFUND: [
            { ...refundReplies.REFUNDED, guard: "refunded" },
            { to: "refund_review", effect: "reviewRefund", description: "The refund result is unknown. Flag it for review." },
          ],
          ...refundReplies,
        },
      },
      refund_review: {
        description: "Check the refund with the provider. If the receipt is missing, staff must follow up.",
        on: {
          ...refundReplies,
          RECEIPT_READY: { to: "refunding", guard: "matchingKey", effect: "requestRefund", description: "The delayed receipt is available. Restart the check without refunding again." },
        },
      },
      refunded: { description: "The goods were returned and the customer was refunded in full; nothing more happens." },
      voided: { description: "No money moved: the order was cancelled in the free window, never paid for, or declined at the charge." },
    },
  },
  {
    callers: { customer: signedInAs("customerId") },
    guards: {
      matchingKey: (_ctx, { state, event }) => state.opId === event.opId,
      paid: async (ctx, { state }) => (await findReceipt(ctx, state.opId))?.outcome === "paid",
      declined: async (ctx, { state }) => (await findReceipt(ctx, state.opId))?.outcome === "declined",
      refunded: async (ctx, { state }) => (await findReceipt(ctx, state.opId))?.outcome === "refunded",
    },
    // `payBy` and `windowClosesAt` are the library's, from their timers'
    // `after`: the effects entering awaiting and authorised leave them out.
    effects: {
      reserve: async (ctx, { row }) => {
        await takeStock(ctx, row.lines);
        return { kind: "awaiting" };
      },
      hold: async (_ctx, { event }) => ({ kind: "authorised", authorisationId: event.authorisationId }),
      requestCapture: async (_ctx, { id, state }) => ({ kind: "capturing", authorisationId: state.authorisationId, opId: `capture:${id}` }),
      reviewCapture: async (_ctx, { state }) => ({ kind: "capture_review", authorisationId: state.authorisationId, opId: state.opId }),
      recordCapture: async (_ctx, { state, event }) => ({
        kind: "captured",
        chargeId: event.type === "CAPTURED" ? event.chargeId : `ch_${state.authorisationId}`,
        capturedAt: Date.now(),
      }),
      requestRefund: async (_ctx, { id, state }) => ({ kind: "refunding", chargeId: state.chargeId, opId: `refund:${id}` }),
      reviewRefund: async (_ctx, { state }) => ({ kind: "refund_review", chargeId: state.chargeId, opId: state.opId }),
      recordRefund: async (_ctx, { state }) => ({ kind: "refunded", chargeId: state.chargeId, refundedAt: Date.now() }),
      // The three ways to void put the stock back. The library tells the fulfillment.
      cancelFree: async (ctx, { row }) => {
        await releaseStock(ctx, row.lines);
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
    jobs: {
      capture: async (ctx, { id, next }) => {
        await ctx.scheduler.runAfter(0, internal.order.provider.runPayment, { orderId: id, opId: next.opId });
      },
      refund: async (ctx, { id, next }) => {
        await ctx.scheduler.runAfter(0, internal.order.provider.runPayment, { orderId: id, opId: next.opId });
      },
      releaseHold: async (ctx, { id, state }) => {
        if (state.kind === "authorised")
          await ctx.runMutation(internal.order.provider.release, { orderId: id, authorisationId: state.authorisationId });
      },
    },
    // The fulfillment is on the same row.
    links: { "fulfillment.ORDER_CANCELLED": ({ id }) => id },
  },
);
