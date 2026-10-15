import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { dueAt } from "../lib/dueAt";
import { oneOf } from "../lib/oneOf";
import { defineMachine } from "../machines";
import { plan } from "./states";

// A SaaS subscription's billing, on `subscriptions.billing`. The payment
// provider's webhooks drive renewals and failures (subscriptions.ts takes
// them, deduplicated by the provider's event ID); the app runs the trial, the
// dunning schedule and pauses itself, with timers.
//
// Webhooks can arrive out of order. Each carries when it happened, and the
// `newer` guard refuses one older than the newest already applied (the row's
// `providerEventAt`, plain app data that the webhook endpoint moves on). It
// has to be on every transition a webhook drives: there's no guard for a
// whole event, or a whole machine.
//
// Workarounds, as in the job queue: guarded alternatives use lib/oneOf.ts,
// and `past_due` and `paused` are due at a time in their data, which
// lib/dueAt.ts moves their timers to.

export const DAY = 24 * 60 * 60 * 1000;
export const TRIAL_MS = 14 * DAY;
export const PERIOD_MS = 30 * DAY;
/** Dunning: the failed invoice is retried this many days after it first failed. */
export const DUNNING_DAYS = [1, 3, 7];
export const PRICES = { basic: 10, pro: 30 } as const;
export const GRACE_MS = 3 * DAY;

const providerEvent = { occurredAt: v.number() };

export const subscription = defineMachine({
  id: "subscription",
  name: "Subscription billing",
  description: "A 14-day trial, then billed every 30 days, with dunning when a payment fails.",
  table: "subscriptions",
  field: "billing",
  rev: "billingRev",
  initial: "trialing",

  events: {
    // From the customer.
    CHANGE_PLAN: { plan },
    PAUSE: { resumeAt: v.number() },
    RESUME: {},
    CANCEL: {},
    // From the provider's webhooks.
    RENEWED: { ...providerEvent, periodStart: v.number(), periodEnd: v.number() },
    PAYMENT_FAILED: { ...providerEvent, invoiceId: v.string() },
  },

  guards: {
    newer: {
      description: "The provider sent a newer event, already applied, so this older one is ignored.",
      needsPayload: true,
    },
    retriesLeft: { description: "That was the last retry." },
    futureDate: { description: "Pick a date to resume in the future.", needsPayload: true },
    otherPlan: { description: "It's on that plan already.", needsPayload: true },
  },
  effects: {
    startPeriod: { returns: "active", description: "The trial is over: the first period starts." },
    renew: { returns: "active", description: "The provider took the money for a new period." },
    switchTrialPlan: { returns: "trialing", description: "Changes the plan. Nothing to prorate in a trial." },
    prorate: { returns: "active", description: "Changes the plan and bills or credits the rest of the period." },
    startDunning: { returns: "past_due", description: "The first retry is due in a day." },
    retryCharge: { returns: "charging", description: "Asks the provider to retry the invoice." },
    nextRetry: { returns: "past_due", description: "Schedules the next retry: day 3, then day 7." },
    startGrace: { returns: "grace", description: "Keeps access for 3 more days." },
    cancelUnpaid: { returns: "canceled", description: "Gives up on the invoice." },
    pause: { returns: "paused", description: "Pauses billing until the date given." },
    resume: { returns: "active", description: "A new period starts." },
    cancelRequested: { returns: "canceled", description: "Notes the customer's cancellation." },
  },

  groups: {
    live: {
      label: "Live",
      states: ["trialing", "active", "past_due", "charging", "grace", "paused"],
      on: { CANCEL: { to: "canceled", effect: "cancelRequested", label: "Cancel" } },
    },
    owing: {
      label: "Owing",
      states: ["past_due", "charging", "grace"],
      on: { RENEWED: { to: "active", guard: "newer", effect: "renew", label: "Paid" } },
    },
  },

  states: {
    trialing: {
      label: "Trialing",
      after: { ms: TRIAL_MS, to: "active", effect: "startPeriod", label: "Trial ends" },
      // No `to`: stays trialing, and the trial's timer keeps running.
      on: { CHANGE_PLAN: { guard: "otherPlan", effect: "switchTrialPlan", label: "Change plan" } },
    },
    active: {
      label: "Active",
      on: {
        RENEWED: { guard: "newer", effect: "renew", label: "Renewed" },
        PAYMENT_FAILED: { to: "past_due", guard: "newer", effect: "startDunning", label: "Payment fails" },
        CHANGE_PLAN: { guard: "otherPlan", effect: "prorate", label: "Change plan", note: "prorated" },
        PAUSE: { to: "paused", guard: "futureDate", effect: "pause", label: "Pause" },
      },
    },
    past_due: {
      label: "Past due",
      description: "A payment failed. Retried on days 1, 3 and 7.",
      // Really due at `nextRetryAt` (lib/dueAt.ts).
      after: { ms: DAY, to: "charging", effect: "retryCharge", label: "Retry due" },
    },
    charging: {
      label: "Retrying the charge",
      on: {
        PAYMENT_FAILED: oneOf(
          { to: "past_due", guard: ["newer", "retriesLeft"], effect: "nextRetry", label: "Retry fails" },
          { to: "grace", guard: "newer", effect: "startGrace", label: "Last retry fails" },
        ),
      },
    },
    grace: {
      label: "Grace period",
      description: "The last retry failed. Access continues for 3 days.",
      after: { ms: GRACE_MS, to: "canceled", effect: "cancelUnpaid", label: "Grace ends" },
    },
    paused: {
      label: "Paused",
      // Really due at `resumeAt` (lib/dueAt.ts).
      after: { ms: PERIOD_MS, to: "active", effect: "resume", label: "Resume date" },
      on: { RESUME: { to: "active", effect: "resume", label: "Resume now" } },
    },
    canceled: { label: "Canceled", final: true },
  },
}).implement({
  guards: {
    newer: (_ctx, { row, event }) => event.occurredAt >= row.providerEventAt,
    retriesLeft: (_ctx, { state }) => state.retries + 1 < DUNNING_DAYS.length,
    futureDate: (_ctx, { event }) => event.resumeAt > Date.now(),
    otherPlan: (_ctx, { state, event }) => event.plan !== state.plan,
  },
  effects: {
    startPeriod: async (_ctx, { state }) => ({
      plan: state.plan,
      periodStart: Date.now(),
      periodEnd: Date.now() + PERIOD_MS,
    }),
    renew: async (_ctx, { state, event }) => ({
      plan: state.plan,
      periodStart: event.periodStart,
      periodEnd: event.periodEnd,
    }),
    switchTrialPlan: async (_ctx, { event }) => ({ plan: event.plan }),
    prorate: async (ctx, { id, state, event }) => {
      await ctx.db.insert("billingAdjustments", {
        subscriptionId: id,
        amount: proration(state, event.plan),
        reason: "plan change",
        from: state.plan,
        to: event.plan,
      });
      return { plan: event.plan, periodStart: state.periodStart, periodEnd: state.periodEnd };
    },
    startDunning: async (_ctx, { state, event }) => ({
      plan: state.plan,
      invoiceId: event.invoiceId,
      failedAt: event.occurredAt,
      retries: 0,
      nextRetryAt: event.occurredAt + DUNNING_DAYS[0] * DAY,
    }),
    retryCharge: async (ctx, { id, row, state }) => {
      await ctx.scheduler.runAfter(0, internal.subscription.provider.retryInvoice, {
        subscriptionId: id,
        accountId: row.accountId,
        invoiceId: state.invoiceId,
        retry: state.retries + 1,
      });
      const { plan, invoiceId, failedAt, retries } = state;
      return { plan, invoiceId, failedAt, retries };
    },
    nextRetry: async (_ctx, { state }) => ({
      plan: state.plan,
      invoiceId: state.invoiceId,
      failedAt: state.failedAt,
      retries: state.retries + 1,
      nextRetryAt: state.failedAt + DUNNING_DAYS[state.retries + 1] * DAY,
    }),
    startGrace: async (_ctx, { state }) => ({
      plan: state.plan,
      invoiceId: state.invoiceId,
      endsAt: Date.now() + GRACE_MS,
    }),
    cancelUnpaid: async (_ctx, { state }) => ({ plan: state.plan, canceledAt: Date.now(), reason: "unpaid" as const }),
    pause: async (_ctx, { state, event }) => ({ plan: state.plan, resumeAt: event.resumeAt }),
    resume: async (_ctx, { state }) => ({
      plan: state.plan,
      periodStart: Date.now(),
      periodEnd: Date.now() + PERIOD_MS,
    }),
    cancelRequested: async (_ctx, { state }) => ({
      plan: state.plan,
      canceledAt: Date.now(),
      reason: "requested" as const,
    }),
  },
  // Receipts for the provider's event IDs: a webhook delivered twice runs once.
  history: { keep: 200 },
});

dueAt(subscription, { past_due: "nextRetryAt", paused: "resumeAt" });

type Active = Extract<Doc<"subscriptions">["billing"], { status: "active" }>;

/** What's left of the period, at the new plan's price less the old one's. Negative is a credit. */
function proration(state: Active, to: Active["plan"]) {
  const left = (state.periodEnd - Date.now()) / (state.periodEnd - state.periodStart);
  return Math.round((PRICES[to] - PRICES[state.plan]) * left * 100) / 100;
}

/**
 * Whether the customer can use the product, per state. A record over every
 * status, so adding a state is a compile error here until someone decides.
 * A check written as `status === "active" || ...` would quietly say no.
 */
export const hasAccess = {
  trialing: true,
  active: true,
  past_due: true,
  charging: true,
  grace: true,
  paused: false,
  canceled: false,
} satisfies Record<(typeof subscription)["~types"]["status"], boolean>;
