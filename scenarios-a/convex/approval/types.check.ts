import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../machines";
import { approval } from "./approval";
import { review } from "./review";

// Compile-time checks for scenario 3. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const approvalId: Id<"approvals">;
declare const otherApprovalId: Id<"approvals">;
declare const documentId: Id<"documents">;

export async function writes() {
  // @ts-expect-error approving by hand: the decision belongs to its machine
  await ctx.db.patch("approvals", approvalId, { state: { kind: "approved", approverId: "ana", decidedAt: 1 } });
  // @ts-expect-error approvals are created by approval.create()
  await ctx.db.insert("approvals", { documentId, round: 1, state: { kind: "approved", approverId: "ana", decidedAt: 1 } });
  // Not caught: `round` is app data, and the join counts approvals by it.
  // Moving one to another round drops it from this round's join.
  await ctx.db.patch("approvals", approvalId, { round: 2 });
  // Not caught either: outside a step, create() isn't checked against any
  // `creates`, so any mutation can add an approver to a round in review.
  await approval.create(ctx, { documentId, round: 1, state: { kind: "pending", approverId: "mallory" } });
}

export async function callers() {
  // @ts-expect-error a round is closed by the review's link, not by a caller
  await approval.send(ctx, approvalId, { type: "ROUND_CLOSED" });
  // @ts-expect-error and an approval's decision reaches the review only by a link
  await review.send(ctx, documentId, { type: "APPROVED" });
}

// Links carry a typed payload, and fan out to a list of IDs.
type RejectArgs = Parameters<typeof approval.implementation.effects.reject>[1];
declare const toReview: RejectArgs["send"];
toReview(review, documentId, { type: "REJECTED", approverId: "ben", reason: "Missing the appendix." });
// @ts-expect-error REJECTED says who and why
toReview(review, documentId, { type: "REJECTED" });
type CloseArgs = Parameters<typeof review.implementation.effects.reject>[1];
declare const fanOut: CloseArgs["send"];
fanOut(approval, [approvalId, otherApprovalId], { type: "ROUND_CLOSED" });
// @ts-expect-error a document's ID isn't an approval's
fanOut(approval, [documentId], { type: "ROUND_CLOSED" });
// The review's effect gets the reason as typed data: no sender row to read.
export const reason = (args: CloseArgs): string => args.event.reason;
