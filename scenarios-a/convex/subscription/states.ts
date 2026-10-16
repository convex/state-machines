import { v } from "convex/values";

// A SaaS subscription's billing, as one union on `subscriptions.state`. The
// payment provider's webhooks drive most of it; the app runs the trial, the
// dunning schedule and pauses itself.
//
// `plan` isn't here. Every state has one, so it's a plain required field on
// the row (schema.ts), and CHANGE_PLAN's effects move it. On v3 it was in
// all seven members, and ten effects copied it.

export const plan = v.union(v.literal("basic"), v.literal("pro"));

export const subscriptionState = v.union(
  // 14 days free. The trial's end is a timer, 14 days after it starts.
  v.object({ kind: v.literal("trialing") }),
  v.object({ kind: v.literal("active"), periodStart: v.number(), periodEnd: v.number() }),
  // Dunning: an invoice failed, and the next retry is due at `nextRetryAt`
  // (days 1, 3 and 7 after the failure). The retry's timer is at that field.
  v.object({
    kind: v.literal("past_due"),
    invoiceId: v.string(),
    failedAt: v.number(),
    retries: v.number(),
    nextRetryAt: v.number(),
  }),
  // A retry is with the provider.
  v.object({ kind: v.literal("charging"), invoiceId: v.string(), failedAt: v.number(), retries: v.number() }),
  // Added later (the migration in the README): the last retry failed, and
  // the customer keeps access until `endsAt`, 3 days on.
  v.object({ kind: v.literal("grace"), invoiceId: v.string(), endsAt: v.number() }),
  // Paused by the customer until `resumeAt`.
  v.object({ kind: v.literal("paused"), resumeAt: v.number() }),
  v.object({
    kind: v.literal("canceled"),
    canceledAt: v.number(),
    reason: v.union(v.literal("requested"), v.literal("unpaid")),
  }),
);
