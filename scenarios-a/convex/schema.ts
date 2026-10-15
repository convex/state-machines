import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { approvalDecision, documentReview } from "./approval/states";
import { jobRun } from "./job/states";
import { orderFulfilment, orderLine, orderPayment } from "./order/states";
import { plan, subscriptionBilling } from "./subscription/states";
import { firstResponseSla, resolutionSla, ticketLifecycle } from "./ticket/states";

// Five scenarios on the v2 library, in one app. Each machine's states are a
// union field from its scenario's states.ts; everything else is app data.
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
    payment: orderPayment,
    paymentRev: v.number(),
    fulfilment: orderFulfilment,
    fulfilmentRev: v.number(),
  })
    .index("by_customer", ["customerId"])
    .index("by_fulfilment", ["fulfilment.status"]),

  // ------------------------------------------------ 2. SaaS subscription
  subscriptions: defineTable({
    accountId: v.string(),
    billing: subscriptionBilling,
    billingRev: v.number(),
    // When the newest provider event applied so far happened. Webhooks can
    // arrive out of order; an older one is refused by a guard.
    providerEventAt: v.number(),
  })
    .index("by_account", ["accountId"])
    .index("by_billing", ["billing.status"]),
  // Proration and other one-off charges, for the next invoice.
  billingAdjustments: defineTable({
    subscriptionId: v.id("subscriptions"),
    amount: v.number(),
    reason: v.string(),
    from: plan,
    to: plan,
  }).index("by_subscription", ["subscriptionId"]),

  // ------------------------------------------------ 3. Document approval
  documents: defineTable({
    ownerId: v.string(),
    title: v.string(),
    review: documentReview,
    reviewRev: v.number(),
  }),
  approvals: defineTable({
    documentId: v.id("documents"),
    round: v.number(),
    decision: approvalDecision,
  })
    .index("by_document_round", ["documentId", "round"])
    // "What's waiting for me" is an index into the state's own data.
    .index("by_approver", ["decision.approverId", "decision.status"]),
  notifications: defineTable({ to: v.string(), text: v.string() }).index("by_to", ["to"]),

  // ------------------------------------------------ 4. Support ticket
  tickets: defineTable({
    customerId: v.string(),
    subject: v.string(),
    priority: v.union(v.literal("normal"), v.literal("urgent")),
    lifecycle: ticketLifecycle,
    lifecycleRev: v.number(),
    firstResponse: firstResponseSla,
    resolution: resolutionSla,
  }).index("by_lifecycle", ["lifecycle.status"]),

  // ------------------------------------------------ 5. AI generation jobs
  jobs: defineTable({
    userId: v.string(),
    prompt: v.string(),
    run: jobRun,
  })
    // A user's running jobs, for the concurrency guard; queued ones, oldest first.
    .index("by_user_run", ["userId", "run.status"])
    .index("by_run", ["run.status"]),
});
