import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { machineTables } from "../../convex/lib/machine";
import { approvalState, reviewState } from "./approval/states";
import { jobState } from "./job/states";
import { fulfillmentState, orderLine, paymentState } from "./order/states";
import { plan, subscriptionState } from "./subscription/states";
import { firstResponseState, lifecycleState, resolutionState } from "./ticket/states";

// Five scenarios on the v5 library, in one app. Each machine's states are a
// union from its scenario's states.ts, on `state`, or on `<name>State` when a
// row holds several machines. Nothing else about a machine is on the row: its
// timers and history are the library's two tables, spread in first.
// Everything else here is app data.
export default defineSchema({
  ...machineTables,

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
    .index("by_fulfillment", ["fulfillmentState.kind"]),

  // ------------------------------------------------ 2. SaaS subscription
  subscriptions: defineTable({
    accountId: v.string(),
    // Every state has a plan, so it's a plain field: CHANGE_PLAN's effects
    // move it. The write guard doesn't cover it (README, new problems).
    plan,
    state: subscriptionState,
    // When the newest provider event applied so far happened. Webhooks can
    // arrive out of order; an older one is refused by a guard.
    providerEventAt: v.number(),
  })
    .index("by_account", ["accountId"])
    .index("by_state", ["state.kind"]),
  // Proration and other one-off charges, for the next invoice.
  billingAdjustments: defineTable({
    subscriptionId: v.id("subscriptions"),
    amount: v.number(),
    reason: v.string(),
    from: plan,
    to: plan,
  }).index("by_subscription", ["subscriptionId"]),

  // The providers' webhooks, by their own event IDs, so a redelivery runs
  // once (lib/webhooks.ts). v4 has no request receipts: duplicates stop at
  // the boundary.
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
    .index("by_approver", ["approverId", "state.kind"]),
  notifications: defineTable({ to: v.string(), text: v.string() }).index("by_to", ["to"]),

  // ------------------------------------------------ 4. Support ticket
  tickets: defineTable({
    customerId: v.string(),
    subject: v.string(),
    priority: v.union(v.literal("normal"), v.literal("urgent")),
    lifecycleState,
    firstResponseState,
    resolutionState,
  }).index("by_lifecycle", ["lifecycleState.kind"]),

  // ------------------------------------------------ 5. AI generation jobs
  jobs: defineTable({
    userId: v.string(),
    prompt: v.string(),
    state: jobState,
  })
    // A user's running jobs, for the concurrency guard; queued ones, oldest first.
    .index("by_user_state", ["userId", "state.kind"])
    .index("by_state", ["state.kind"]),
});
