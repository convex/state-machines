import { v } from "convex/values";
import { defineMachine } from "@convex-dev/state-machines";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { signedInAs } from "../lib/auth";
import { findReceipt, RECONCILE_MS } from "../lib/webhooks";
import schema from "../schema";
import { plan } from "./states";

// A SaaS subscription's billing, on `subscriptions.state`. The payment
// provider's webhooks drive renewals and failures (subscriptions.ts takes
// them, and drops a redelivery by the provider's event ID); the app runs the
// trial, the dunning schedule and pauses itself, with timers, each due at a
// time in its state's data: the trial's end at `trialEndsAt`, which the
// library sets from its `after`, and the dunning retries, the grace period
// and the pause at the times their effects write.
//
// Webhooks can arrive out of order. Each carries when it happened, and the
// `newer` guard refuses one older than the newest already applied (the row's
// `providerEventAt`, which the effects of those transitions move on). Both
// have to be on every transition a webhook drives: there's no guard, or
// effect, for a whole event.

export const DAY = 24 * 60 * 60 * 1000;
export const TRIAL_MS = 14 * DAY;
export const PERIOD_MS = 30 * DAY;
/** Dunning: the failed invoice is retried this many days after it first failed. */
export const DUNNING_DAYS = [1, 3, 7];
export const PRICES = { basic: 10, pro: 30 } as const;
export const GRACE_MS = 3 * DAY;

const providerEvent = { occurredAt: v.number(), invoiceId: v.string(), opId: v.optional(v.string()) };

// Shared transitions, spread into each state that has them. `cancellable` is
// in every state but canceled. An overdue invoice can still be paid.
const cancellable = { CANCEL: { to: "canceled", effect: "cancelRequested", description: "The customer cancels their subscription; it ends straight away." } } as const;
const paid = { RENEWED: { to: "active", guard: ["newer", "currentAttempt", "sameInvoice"], effect: "renew", description: "The provider reports the overdue invoice paid after all; the subscription is back in good standing for a new period." } } as const;

const retryReplies = {
  PAYMENT_FAILED: [
    { to: "past_due", guard: ["newer", "currentAttempt", "sameInvoice", "retriesLeft"], effect: "nextRetry", description: "The retry failed but there are retries left, so we wait for the next one." },
    { to: "grace", guard: ["newer", "currentAttempt", "sameInvoice"], effect: "startGrace", description: "The last retry failed too, so the customer gets a final 3 days before the subscription ends." },
  ],
  ...paid,
  ...cancellable,
} as const;

export const subscription = defineMachine(
  schema,
  {
    name: "subscription",
    table: "subscriptions",
    description: "A customer's SaaS subscription: a free trial, then billing every 30 days, with retries and a grace period when a payment fails, and pauses on request.",
    callers: { customer: "Only the subscribed account can do that." },
    events: {
      customer: { SUBSCRIBE: {}, CHANGE_PLAN: { plan }, PAUSE: { resumeAt: v.number() }, RESUME: {}, CANCEL: {} },
      // From the provider's webhooks, through an internalMutation.
      server: {
        RECEIPT_READY: { opId: v.string() },
        RENEWED: { ...providerEvent, periodStart: v.number(), periodEnd: v.number() },
        PAYMENT_FAILED: providerEvent,
      },
    },
    guards: {
      paid: "The provider has no successful retry for this operation.",
      declined: "The provider has no decline for this operation.",
      currentAttempt: "This result belongs to a different attempt.",
      unpaidInvoice: "This invoice has already been paid.",
      sameInvoice: "This result belongs to a different invoice.",
      newer: "The provider sent a newer event, already applied, so this older one is ignored.",
      retriesLeft: "That was the last retry.",
      futureDate: "Pick a date to resume in the future.",
      otherPlan: "It's on that plan already.",
    },

    states: {
      start: { on: { SUBSCRIBE: { to: "trialing", description: "The customer signs up and starts a 14-day free trial." } } },
      trialing: {
        description: "The customer is trying the product free for 14 days, with full access.",
        timers: { TRIAL_OVER: { at: "trialEndsAt", after: TRIAL_MS, description: "The 14-day free trial has ended." } },
        on: {
          TRIAL_OVER: { to: "active", effect: "startPeriod", description: "The trial is over, so the first paid 30-day period begins." },
          // No `to`: stays trialing, and the library keeps trialEndsAt.
          CHANGE_PLAN: { guard: "otherPlan", effect: "switchPlan", description: "The customer picks a different plan during the trial; nothing is charged, and the trial's end date doesn't move." },
          ...cancellable,
        },
      },
      active: {
        description: "The subscription is paid up and the customer has full access for the current period.",
        on: {
          RENEWED: { guard: ["newer", "currentAttempt"], effect: "renew", description: "The provider reports the next period paid; the subscription carries on into it." },
          PAYMENT_FAILED: { to: "past_due", guard: ["newer", "currentAttempt", "unpaidInvoice"], effect: "startDunning", description: "The provider couldn't take a renewal payment, so we start retrying it on a schedule (days 1, 3 and 7)." },
          CHANGE_PLAN: { guard: "otherPlan", effect: "prorate", description: "The customer switches plan mid-period; they are charged or credited the difference for the time left." },
          PAUSE: { to: "paused", guard: "futureDate", effect: "pause", description: "The customer pauses their subscription until a date they choose." },
          ...cancellable,
        },
      },
      past_due: {
        description: "A payment failed and the customer keeps access while we wait for the next scheduled retry (1, 3 and 7 days after the failure).",
        timers: { RETRY_DUE: { at: "nextRetryAt", description: "The next scheduled retry of the failed payment is due." } },
        on: { RETRY_DUE: { to: "charging", effect: "retryCharge", job: "retryInvoice", description: "It's time to retry, so we ask the provider to charge the failed invoice again." }, ...paid, ...cancellable },
      },
      charging: {
        description: "A retry of the failed payment is with the provider and we are waiting for its answer.",
        timers: { CHECK_CHARGE: { at: "reconcileAt", after: RECONCILE_MS, description: "Five minutes have passed without an answer to the retry." } },
        on: {
          CHECK_CHARGE: [
            { to: "active", guard: "paid", effect: "recoverRenewal", description: "The receipt confirms the retry was paid." },
            { to: "past_due", guard: ["declined", "retriesLeft"], effect: "nextRetry", description: "The receipt confirms a decline. Wait for the next retry." },
            { to: "grace", guard: "declined", effect: "startGrace", description: "The receipt confirms the last retry failed." },
            { to: "charge_review", effect: "reviewCharge", description: "The retry result is unknown. Flag the invoice for review." },
          ],
          ...retryReplies,
        },
      },
      charge_review: {
        description: "Check the invoice with the provider. The customer keeps access while staff investigate a missing receipt.",
        on: {
          ...retryReplies,
          RECEIPT_READY: { to: "charging", guard: "currentAttempt", effect: "resumeCheck", description: "The delayed receipt is available. Restart the check without charging again." },
        },
      },
      grace: {
        description: "Every retry failed; the customer keeps access for 3 more days in case they pay.",
        timers: { GRACE_OVER: { at: "endsAt", description: "The 3-day grace period after the last failed retry has run out." } },
        on: { GRACE_OVER: { to: "canceled", effect: "cancelUnpaid", description: "The customer never paid, so the subscription is cancelled for non-payment." }, ...paid, ...cancellable },
      },
      paused: {
        description: "The customer has paused their subscription until a chosen date; they have no access and aren't billed.",
        timers: { RESUME_DUE: { at: "resumeAt", description: "The date the customer chose to resume on has arrived." } },
        on: {
          RESUME_DUE: { to: "active", effect: "resume", description: "The pause is over, so a fresh 30-day period begins." },
          RESUME: { to: "active", effect: "resume", description: "The customer resumes early; a fresh 30-day period begins now." },
          ...cancellable,
        },
      },
      canceled: { description: "The subscription has ended, at the customer's request or because they didn't pay; access is gone." },
    },
  },
  {
    callers: { customer: signedInAs("accountId") },
    guards: {
      paid: async (ctx, { state }) => (await findReceipt(ctx, state.opId))?.outcome === "paid",
      declined: async (ctx, { state }) => (await findReceipt(ctx, state.opId))?.outcome === "declined",
      // A separate payment can settle the invoice. A worker reply must
      // match this attempt, even if two attempts have the same timestamp.
      currentAttempt: (_ctx, { state, event }) =>
        (event.type === "RENEWED" && event.opId === undefined) || event.opId === ("opId" in state ? state.opId : undefined),
      newer: (_ctx, { row, event }) => event.occurredAt >= row.providerEventAt,
      unpaidInvoice: (_ctx, { state, event }) => state.paidInvoiceId !== event.invoiceId,
      sameInvoice: (_ctx, { state, event }) => event.invoiceId === state.invoiceId,
      retriesLeft: (_ctx, { state }) => state.retries + 1 < DUNNING_DAYS.length,
      futureDate: (_ctx, { event }) => event.resumeAt > Date.now(),
      otherPlan: (_ctx, { row, event }) => event.plan !== row.plan,
    },
    jobs: {
      retryInvoice: async (ctx, { id, next }) => {
        await ctx.scheduler.runAfter(0, internal.subscription.provider.retryInvoice, { subscriptionId: id, opId: next.opId });
      },
    },
    effects: {
      startPeriod: async () => ({ kind: "active", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS }),
      // Stays active, or enters it after an overdue invoice is paid.
      renew: async (ctx, { id, event }) => {
        await applied(ctx, id, event);
        return { kind: "active", paidInvoiceId: event.invoiceId, periodStart: event.periodStart, periodEnd: event.periodEnd };
      },
      // Staying put: the plan is the row's, and the state is returned as it was.
      switchPlan: async (ctx, { id, state, event }) => {
        await ctx.db.patch("subscriptions", id, { plan: event.plan });
        return state;
      },
      prorate: async (ctx, { id, row, state, event }) => {
        await ctx.db.insert("billingAdjustments", {
          subscriptionId: id,
          amount: proration(state, row.plan, event.plan),
          reason: "plan change",
          from: row.plan,
          to: event.plan,
        });
        await ctx.db.patch("subscriptions", id, { plan: event.plan });
        return state;
      },
      startDunning: async (ctx, { id, event }) => {
        await applied(ctx, id, event);
        return {
          kind: "past_due",
          invoiceId: event.invoiceId,
          failedAt: event.occurredAt,
          retries: 0,
          nextRetryAt: event.occurredAt + DUNNING_DAYS[0] * DAY,
        };
      },
      retryCharge: async (_ctx, { state: { invoiceId, failedAt, retries } }) =>
        ({ kind: "charging", invoiceId, failedAt, retries, opId: crypto.randomUUID() }),
      resumeCheck: async (_ctx, { state }) => ({ ...state, kind: "charging" }),
      reviewCharge: async (_ctx, { state: { invoiceId, failedAt, retries, opId } }) =>
        ({ kind: "charge_review", invoiceId, failedAt, retries, opId }),
      recoverRenewal: async (ctx, { id, state }) => {
        const receipt = (await findReceipt(ctx, state.opId))!;
        await applied(ctx, id, receipt);
        return { kind: "active", paidInvoiceId: state.invoiceId, periodStart: receipt.occurredAt, periodEnd: receipt.occurredAt + PERIOD_MS };
      },
      nextRetry: async (ctx, { id, state, event }) => {
        await applied(ctx, id, event.type === "CHECK_CHARGE" ? (await findReceipt(ctx, state.opId))! : event);
        return {
          kind: "past_due",
          invoiceId: state.invoiceId,
          failedAt: state.failedAt,
          retries: state.retries + 1,
          nextRetryAt: state.failedAt + DUNNING_DAYS[state.retries + 1] * DAY,
        };
      },
      startGrace: async (ctx, { id, state, event }) => {
        await applied(ctx, id, event.type === "CHECK_CHARGE" ? (await findReceipt(ctx, state.opId))! : event);
        return { kind: "grace", invoiceId: state.invoiceId, endsAt: Date.now() + GRACE_MS };
      },
      cancelUnpaid: async () => ({ kind: "canceled", canceledAt: Date.now(), reason: "unpaid" }),
      pause: async (_ctx, { event }) => ({ kind: "paused", resumeAt: event.resumeAt }),
      resume: async () => ({ kind: "active", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS }),
      cancelRequested: async (_ctx, { state }) => ({
        kind: "canceled", canceledAt: Date.now(), reason: "requested",
        ...("opId" in state ? { reviewOpId: state.opId } : {}),
      }),
    },
  },
);

// The newest provider event applied so far, for `newer`. `newer` passed, so it only moves on.
async function applied(ctx: MutationCtx, id: Id<"subscriptions">, event: { occurredAt: number }) {
  await ctx.db.patch("subscriptions", id, { providerEventAt: event.occurredAt });
}

type Active = Extract<Doc<"subscriptions">["state"], { kind: "active" }>;
type Plan = Doc<"subscriptions">["plan"];

/** What's left of the period, at the new plan's price less the old one's. Negative is a credit. */
function proration(state: Active, from: Plan, to: Plan) {
  const left = (state.periodEnd - Date.now()) / (state.periodEnd - state.periodStart);
  return Math.round((PRICES[to] - PRICES[from]) * left * 100) / 100;
}

/**
 * Whether the customer can use the product, per state. A record over every
 * state, so adding one is a compile error here until someone decides. A
 * check written as `kind === "active" || ...` would quietly say no.
 */
export const hasAccess = {
  trialing: true,
  active: true,
  past_due: true,
  charging: true,
  charge_review: true,
  grace: true,
  paused: false,
  canceled: false,
} satisfies Record<(typeof subscription)["~types"]["kind"], boolean>;
