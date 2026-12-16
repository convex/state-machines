import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { approvalState, reviewState } from "./approval/states";
import { jobState } from "./job/states";
import { fulfillmentState, orderLine, paymentState } from "./order/states";
import { plan, subscriptionState } from "./subscription/states";
import { firstResponseState, lifecycleState, resolutionState } from "./ticket/states";

// Five scenarios in one app. Each machine's states are a union from its
// scenario's states.ts, on `state`, or on `<name>State` when a row holds
// several machines. A timer's deadline is a field of its state, with an index
// the timers' loop finds the rows due by, and the machines' history is in the
// stateMachines component (convex.config.ts). Everything else here is app data.
export default defineSchema({
  // ------------------------------------------------ 1. E-commerce order
  products: defineTable({
    name: v.string(),
    price: v.number(),
    // Shared by every order: placing one takes from it, voiding or a return
    // puts back. Every order for a product reads and writes this one row.
    stock: v.number(),
  }),
  orders: defineTable({
    customerId: v.string(),
    lines: v.array(orderLine),
    total: v.number(),
    paymentState,
    fulfillmentState,
  })
    .index("by_customer", ["customerId"])
    .index("by_fulfillment", ["fulfillmentState.kind"])
    // The payment's deadlines, for the timers' loop.
    .index("by_paymentState_reconcileAt", ["paymentState.kind", "paymentState.reconcileAt"])
    .index("by_paymentState_payBy", ["paymentState.kind", "paymentState.payBy"])
    .index("by_paymentState_windowClosesAt", ["paymentState.kind", "paymentState.windowClosesAt"]),

  // ------------------------------------------------ 2. SaaS subscription
  subscriptions: defineTable({
    accountId: v.string(),
    // Every state has a plan, so it's a plain field: CHANGE_PLAN's effects
    // move it. The write guard doesn't cover a plain field (writeGuard.test.ts).
    plan,
    state: subscriptionState,
    // When the newest provider event applied so far happened. Webhooks can
    // arrive out of order; an older one is refused by a guard.
    providerEventAt: v.number(),
  })
    .index("by_account", ["accountId"])
    // The trial's end, the dunning retries, the grace period and the pause.
    .index("by_state_reconcileAt", ["state.kind", "state.reconcileAt"])
    .index("by_state_trialEndsAt", ["state.kind", "state.trialEndsAt"])
    .index("by_state_nextRetryAt", ["state.kind", "state.nextRetryAt"])
    .index("by_state_endsAt", ["state.kind", "state.endsAt"])
    .index("by_state_resumeAt", ["state.kind", "state.resumeAt"]),
  // Proration and other one-off charges, for the next invoice.
  billingAdjustments: defineTable({
    subscriptionId: v.id("subscriptions"),
    amount: v.number(),
    reason: v.string(),
    from: plan,
    to: plan,
  }).index("by_subscription", ["subscriptionId"]),

  // The providers' webhooks, by their own event IDs, so a redelivery runs
  // once (lib/webhooks.ts). The library keeps no request receipts, so
  // duplicates stop at the boundary.
  providerReceipts: defineTable({
    opId: v.string(),
    occurredAt: v.number(),
    outcome: v.union(v.literal("paid"), v.literal("declined"), v.literal("refunded"), v.literal("released")),
  }).index("by_op", ["opId"]),
  providerEvents: defineTable({ eventId: v.string(), event: v.any() }).index("by_eventId", ["eventId"]),

  // ------------------------------------------------ 3. Document approval
  documents: defineTable({
    ownerId: v.string(),
    title: v.string(),
    state: reviewState,
  }),
  approvals: defineTable({
    documentId: v.id("documents"),
    round: v.number(),
    // Who must decide, in every state: a plain field, moved by REASSIGN's
    // effect, and what the `approver` role checks.
    approverId: v.string(),
    state: approvalState,
  })
    .index("by_document_round", ["documentId", "round"])
    // "What's waiting for me".
    .index("by_approver", ["approverId", "state.kind"])
    // The escalation's deadline.
    .index("by_state_overdueAt", ["state.kind", "state.overdueAt"]),
  notifications: defineTable({ to: v.string(), text: v.string() }).index("by_to", ["to"]),

  // ------------------------------------------------ 4. Support ticket
  tickets: defineTable({
    customerId: v.string(),
    subject: v.string(),
    priority: v.union(v.literal("normal"), v.literal("urgent")),
    lifecycleState,
    firstResponseState,
    resolutionState,
  })
    // Each machine's deadline: the auto-close and the two SLA clocks.
    .index("by_lifecycleState_closesAt", ["lifecycleState.kind", "lifecycleState.closesAt"])
    .index("by_firstResponseState_dueAt", ["firstResponseState.kind", "firstResponseState.dueAt"])
    .index("by_resolutionState_dueAt", ["resolutionState.kind", "resolutionState.dueAt"]),

  // ------------------------------------------------ 5. AI generation jobs
  jobs: defineTable({
    userId: v.string(),
    prompt: v.string(),
    state: jobState,
  })
    // A user's running jobs, for the concurrency guard; queued ones, oldest first.
    .index("by_user_state", ["userId", "state.kind"])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes -- the queue, oldest first, by _creationTime.
    .index("by_state", ["state.kind"])
    // The heartbeat's deadline and the backoff's.
    .index("by_state_deadline", ["state.kind", "state.deadline"])
    .index("by_state_retryAt", ["state.kind", "state.retryAt"]),
});
