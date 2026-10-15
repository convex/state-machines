import { v } from "convex/values";
import { internal } from "../_generated/api";
import { defineMachine } from "../machines";
import { fulfillment } from "./fulfillment";
import { releaseStock } from "./stock";

// An order's payment, on `orders.paymentState`. Its sibling on the same row
// is the fulfillment (fulfillment.ts). They tell each other with typed links
// to the row's own ID, and the fulfillment's guards read this machine's
// field straight off the row.
//
// The provider's calls (capture, refund, void) can't run in a step: a step is
// a mutation. So an effect schedules an action (provider.ts), the state says
// the call is in flight (`capturing`, `refunding`), and the provider's answer
// comes back as a server event, deduplicated by its event ID.

export const WINDOW_MS = 30 * 60 * 1000;

export const payment = defineMachine(
  {
    name: "payment",
    table: "orders",
    field: "paymentState",
    initial: "awaiting",
    events: {
      // From the customer.
      public: { CANCEL: {} },
      // From the provider (webhooks, or the action's own result): only an
      // internalMutation can send these.
      server: {
        AUTHORISED: { authorisationId: v.string() },
        CAPTURED: { chargeId: v.string() },
        CAPTURE_FAILED: { reason: v.string() },
        REFUNDED: {},
      },
      fulfillment: { RETURNED: {} },
    },

    groups: {
      cancellable: {
        label: "Free to cancel",
        states: ["awaiting", "authorised"],
        on: { CANCEL: { to: "voided", effect: "cancelFree", sends: "fulfillment.ORDER_CANCELLED", label: "Cancel" } },
      },
    },

    states: {
      awaiting: {
        label: "Awaiting payment",
        timers: { NEVER_PAID: { after: WINDOW_MS } },
        on: {
          AUTHORISED: { to: "authorised", effect: "hold", label: "Authorised" },
          NEVER_PAID: { to: "voided", effect: "expireUnpaid", sends: "fulfillment.ORDER_CANCELLED", label: "Never paid" },
        },
      },
      authorised: {
        label: "Authorised",
        // The free window: leaving `authorised` drops the capture.
        timers: { WINDOW_CLOSED: { after: WINDOW_MS } },
        on: { WINDOW_CLOSED: { to: "capturing", effect: "requestCapture", label: "Window closes" } },
      },
      capturing: {
        label: "Capturing",
        on: {
          CAPTURED: { to: "captured", effect: "recordCapture", label: "Captured" },
          CAPTURE_FAILED: { to: "voided", effect: "decline", sends: "fulfillment.ORDER_CANCELLED", label: "Declined" },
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
      refunded: { label: "Refunded" },
      voided: { label: "Voided" },
    },
  },
  {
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
      // The three ways to void put the stock back and tell the fulfillment.
      cancelFree: async (ctx, { id, row, state, send }) => {
        await releaseStock(ctx, row.lines);
        if (state.kind === "authorised")
          await ctx.scheduler.runAfter(0, internal.order.provider.release, {
            orderId: id,
            authorisationId: state.authorisationId,
          });
        send(fulfillment, id, { type: "ORDER_CANCELLED" });
        return { reason: "cancelled", voidedAt: Date.now() };
      },
      expireUnpaid: async (ctx, { id, row, send }) => {
        await releaseStock(ctx, row.lines);
        send(fulfillment, id, { type: "ORDER_CANCELLED" });
        return { reason: "unpaid", voidedAt: Date.now() };
      },
      decline: async (ctx, { id, row, send }) => {
        await releaseStock(ctx, row.lines);
        send(fulfillment, id, { type: "ORDER_CANCELLED" });
        return { reason: "declined", voidedAt: Date.now() };
      },
    },
    // Receipts for the provider's event IDs: a webhook delivered twice runs once.
    history: { keep: 100 },
  },
);
