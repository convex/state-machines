import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// A SaaS subscription's billing, as one union field. The payment provider's
// webhooks drive most of it; the app runs the trial, the dunning schedule and
// pauses itself.
//
// `plan` is in every member. It changes only through the machine
// (CHANGE_PLAN, with proration), so it can't be a plain app field, which any
// mutation could patch. A field union has no data shared by all its states,
// so each member repeats it and every effect carries it forward.

export const plan = v.union(v.literal("basic"), v.literal("pro"));

export const subscriptionBilling = v.union(
  // 14 days free. The timer is the trial's end.
  v.object({ status: v.literal("trialing"), plan, timer: machineTimer }),
  v.object({
    status: v.literal("active"),
    plan,
    periodStart: v.number(),
    periodEnd: v.number(),
  }),
  // Dunning: an invoice failed, and the next retry is due at `nextRetryAt`
  // (days 1, 3 and 7 after the failure).
  v.object({
    status: v.literal("past_due"),
    plan,
    invoiceId: v.string(),
    failedAt: v.number(),
    retries: v.number(),
    nextRetryAt: v.number(),
    timer: machineTimer,
  }),
  // A retry is with the provider.
  v.object({
    status: v.literal("charging"),
    plan,
    invoiceId: v.string(),
    failedAt: v.number(),
    retries: v.number(),
  }),
  // Added later (the migration in the README): the last retry failed, and
  // the customer keeps access for 3 more days before it's canceled.
  v.object({
    status: v.literal("grace"),
    plan,
    invoiceId: v.string(),
    endsAt: v.number(),
    timer: machineTimer,
  }),
  // Paused by the customer until `resumeAt`.
  v.object({ status: v.literal("paused"), plan, resumeAt: v.number(), timer: machineTimer }),
  v.object({
    status: v.literal("canceled"),
    plan,
    canceledAt: v.number(),
    reason: v.union(v.literal("requested"), v.literal("unpaid")),
  }),
);
