import { v } from "convex/values";

// A SaaS subscription's billing, as one union on `subscriptions.state`. The
// payment provider's webhooks drive most of it; the app runs the trial, the
// dunning schedule and pauses itself.
//
// `plan` is in every member. It changes only through the machine
// (CHANGE_PLAN, with proration), so it can't be a plain app field, which any
// mutation could patch. A union still has no data shared by all its states,
// so each member repeats it, and every effect that changes state carries it.

export const plan = v.union(v.literal("basic"), v.literal("pro"));

export const subscriptionState = v.union(
  // 14 days free. The trial's end is a timer, 14 days after it starts.
  v.object({ kind: v.literal("trialing"), plan }),
  v.object({
    kind: v.literal("active"),
    plan,
    periodStart: v.number(),
    periodEnd: v.number(),
  }),
  // Dunning: an invoice failed, and the next retry is due at `nextRetryAt`
  // (days 1, 3 and 7 after the failure). The retry's timer is at that field.
  v.object({
    kind: v.literal("past_due"),
    plan,
    invoiceId: v.string(),
    failedAt: v.number(),
    retries: v.number(),
    nextRetryAt: v.number(),
  }),
  // A retry is with the provider.
  v.object({
    kind: v.literal("charging"),
    plan,
    invoiceId: v.string(),
    failedAt: v.number(),
    retries: v.number(),
  }),
  // Added later (the migration in the README): the last retry failed, and
  // the customer keeps access until `endsAt`, 3 days on.
  v.object({
    kind: v.literal("grace"),
    plan,
    invoiceId: v.string(),
    endsAt: v.number(),
  }),
  // Paused by the customer until `resumeAt`.
  v.object({ kind: v.literal("paused"), plan, resumeAt: v.number() }),
  v.object({
    kind: v.literal("canceled"),
    plan,
    canceledAt: v.number(),
    reason: v.union(v.literal("requested"), v.literal("unpaid")),
  }),
);
