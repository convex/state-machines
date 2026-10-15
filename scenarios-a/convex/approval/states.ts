import { v } from "convex/values";

// Document approval: a document's review, and one approval row per required
// approver, each with its own machine. The document moves when every
// approval of the round is approved, or as soon as one is rejected.

/** The most approvers a round can have. Here, not in a machine module: the two machines import each other. */
export const MAX_APPROVERS = 20;

export const reviewState = v.union(
  v.object({ kind: v.literal("draft") }),
  // `round` counts submissions, so a resubmit's approvals are told apart
  // from the last round's.
  v.object({ kind: v.literal("in_review"), round: v.number(), submittedAt: v.number() }),
  v.object({ kind: v.literal("approved"), round: v.number(), approvedAt: v.number() }),
  v.object({
    kind: v.literal("rejected"),
    round: v.number(),
    rejectedBy: v.string(),
    reason: v.string(),
    rejectedAt: v.number(),
  }),
);

// One approver's decision. `approverId` is in every member: who must decide
// can only change through REASSIGN, so it's the machine's, not the app's.
export const approvalState = v.union(
  // Escalates after 48 hours without a decision.
  v.object({ kind: v.literal("pending"), approverId: v.string() }),
  v.object({ kind: v.literal("escalated"), approverId: v.string(), escalatedAt: v.number() }),
  v.object({ kind: v.literal("approved"), approverId: v.string(), decidedAt: v.number() }),
  v.object({
    kind: v.literal("rejected"),
    approverId: v.string(),
    reason: v.string(),
    decidedAt: v.number(),
  }),
  // The round ended without this decision: another approver rejected.
  v.object({ kind: v.literal("cancelled"), approverId: v.string(), cancelledAt: v.number() }),
);
