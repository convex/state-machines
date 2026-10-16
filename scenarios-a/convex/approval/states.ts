import { v } from "convex/values";

// Document approval: a document's review, and one approval row per required
// approver, each with its own machine. The document moves when every
// approval of the round is approved, or as soon as one is rejected.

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

// One approver's decision. Who must decide is the row's `approverId`, a
// plain field every state has (schema.ts); on v3 it was in all five members.
export const approvalState = v.union(
  // Escalates at `overdueAt`, 48 hours after it was asked for or reassigned.
  v.object({ kind: v.literal("pending"), overdueAt: v.number() }),
  v.object({ kind: v.literal("escalated"), escalatedAt: v.number() }),
  v.object({ kind: v.literal("approved"), decidedAt: v.number() }),
  v.object({ kind: v.literal("rejected"), reason: v.string(), decidedAt: v.number() }),
  // The round ended without this decision: another approver rejected.
  v.object({ kind: v.literal("cancelled"), cancelledAt: v.number() }),
);
