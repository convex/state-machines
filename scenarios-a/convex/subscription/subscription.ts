import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { signedInAs } from "../lib/auth";
import schema from "../schema";
import { plan } from "./states";

// A SaaS subscription's billing, on `subscriptions.state`. The payment
// provider's webhooks drive renewals and failures (subscriptions.ts takes
// them, and drops a redelivery by the provider's event ID); the app runs the
// trial, the dunning schedule and pauses itself, with timers. The dunning
// retries and the pause are due at a time in their state's data (`at`).
//
// Webhooks can arrive out of order. Each carries when it happened, and the
// `newer` guard refuses one older than the newest already applied (the row's
// `providerEventAt`, which the effects of those transitions move on). Both
// have to be on every transition a webhook drives: there's still no guard,
// or effect, for a whole event.

export const DAY = 24 * 60 * 60 * 1000;
export const TRIAL_MS = 14 * DAY;
export const PERIOD_MS = 30 * DAY;
/** Dunning: the failed invoice is retried this many days after it first failed. */
export const DUNNING_DAYS = [1, 3, 7];
export const PRICES = { basic: 10, pro: 30 } as const;
export const GRACE_MS = 3 * DAY;

const providerEvent = { occurredAt: v.number() };

// What v3's groups did: one transition, named in each state that has it.
// `live` is every state but canceled; `owing` is past_due, charging and grace.
const cancellable = { CANCEL: { to: "canceled", effect: "cancelRequested" } } as const;
const paid = { RENEWED: { to: "active", guard: "newer", effect: "renew" } } as const;

export const subscription = defineMachine(
  schema,
  {
    name: "subscription",
    table: "subscriptions",
    labels: {
      SUBSCRIBE: "Subscribe",
      CANCEL: "Cancel",
      RENEWED: "Paid",
      CHANGE_PLAN: "Change plan",
      TRIAL_OVER: "Trial ends",
      PAYMENT_FAILED: "Payment fails",
      PAUSE: "Pause",
      RETRY_DUE: "Retry due",
      GRACE_OVER: "Grace ends",
      RESUME_DUE: "Resume date",
      RESUME: "Resume now",
    },
    callers: { customer: "Only the subscribed account can do that." },
    events: {
      customer: { SUBSCRIBE: {}, CHANGE_PLAN: { plan }, PAUSE: { resumeAt: v.number() }, RESUME: {}, CANCEL: {} },
      // From the provider's webhooks, through an internalMutation.
      server: {
        RENEWED: { ...providerEvent, periodStart: v.number(), periodEnd: v.number() },
        PAYMENT_FAILED: { ...providerEvent, invoiceId: v.string() },
      },
    },
    guards: {
      newer: "The provider sent a newer event, already applied, so this older one is ignored.",
      retriesLeft: "That was the last retry.",
      futureDate: "Pick a date to resume in the future.",
      otherPlan: "It's on that plan already.",
    },

    states: {
      start: { on: { SUBSCRIBE: { to: "trialing" } } },
      trialing: {
        label: "Trialing",
        timers: { TRIAL_OVER: { after: TRIAL_MS } },
        on: {
          TRIAL_OVER: { to: "active", effect: "startPeriod" },
          // No `to`: stays trialing, and the trial's timer keeps running.
          CHANGE_PLAN: { guard: "otherPlan", effect: "switchPlan" },
          ...cancellable,
        },
      },
      active: {
        label: "Active",
        on: {
          RENEWED: { guard: "newer", effect: "renew" },
          PAYMENT_FAILED: { to: "past_due", guard: "newer", effect: "startDunning" },
          CHANGE_PLAN: { guard: "otherPlan", effect: "prorate" },
          PAUSE: { to: "paused", guard: "futureDate", effect: "pause" },
          ...cancellable,
        },
      },
      past_due: {
        label: "Past due",
        timers: { RETRY_DUE: { at: "nextRetryAt" } },
        on: { RETRY_DUE: { to: "charging", effect: "retryCharge" }, ...paid, ...cancellable },
      },
      charging: {
        label: "Retrying the charge",
        on: {
          PAYMENT_FAILED: [
            { to: "past_due", guard: ["newer", "retriesLeft"], effect: "nextRetry" },
            { to: "grace", guard: "newer", effect: "startGrace" },
          ],
          ...paid,
          ...cancellable,
        },
      },
      grace: {
        label: "Grace period",
        timers: { GRACE_OVER: { at: "endsAt" } },
        on: { GRACE_OVER: { to: "canceled", effect: "cancelUnpaid" }, ...paid, ...cancellable },
      },
      paused: {
        label: "Paused",
        timers: { RESUME_DUE: { at: "resumeAt" } },
        on: {
          RESUME_DUE: { to: "active", effect: "resume" },
          RESUME: { to: "active", effect: "resume" },
          ...cancellable,
        },
      },
      canceled: { label: "Canceled" },
    },
  },
  {
    callers: { customer: signedInAs("accountId") },
    guards: {
      newer: (_ctx, { row, event }) => event.occurredAt >= row.providerEventAt,
      retriesLeft: (_ctx, { state }) => state.retries + 1 < DUNNING_DAYS.length,
      futureDate: (_ctx, { event }) => event.resumeAt > Date.now(),
      otherPlan: (_ctx, { row, event }) => event.plan !== row.plan,
    },
    effects: {
      startPeriod: async () => ({ kind: "active", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS }),
      // Stays active, or enters it from past_due, charging or grace.
      renew: async (ctx, { id, event }) => {
        await applied(ctx, id, event);
        return { kind: "active", periodStart: event.periodStart, periodEnd: event.periodEnd };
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
      retryCharge: async (ctx, { id, row, state }) => {
        await ctx.scheduler.runAfter(0, internal.subscription.provider.retryInvoice, {
          subscriptionId: id,
          accountId: row.accountId,
          invoiceId: state.invoiceId,
          retry: state.retries + 1,
        });
        const { invoiceId, failedAt, retries } = state;
        return { kind: "charging", invoiceId, failedAt, retries };
      },
      nextRetry: async (ctx, { id, state, event }) => {
        await applied(ctx, id, event);
        return {
          kind: "past_due",
          invoiceId: state.invoiceId,
          failedAt: state.failedAt,
          retries: state.retries + 1,
          nextRetryAt: state.failedAt + DUNNING_DAYS[state.retries + 1] * DAY,
        };
      },
      startGrace: async (ctx, { id, state, event }) => {
        await applied(ctx, id, event);
        return { kind: "grace", invoiceId: state.invoiceId, endsAt: Date.now() + GRACE_MS };
      },
      cancelUnpaid: async () => ({ kind: "canceled", canceledAt: Date.now(), reason: "unpaid" }),
      pause: async (_ctx, { event }) => ({ kind: "paused", resumeAt: event.resumeAt }),
      resume: async () => ({ kind: "active", periodStart: Date.now(), periodEnd: Date.now() + PERIOD_MS }),
      cancelRequested: async () => ({ kind: "canceled", canceledAt: Date.now(), reason: "requested" }),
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
  grace: true,
  paused: false,
  canceled: false,
} satisfies Record<(typeof subscription)["~types"]["kind"], boolean>;
