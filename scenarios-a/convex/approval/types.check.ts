import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { approval } from "./approval";
import { review } from "./review";

// Compile-time checks for scenario 3. Nothing runs this file. Each
// expected error must really be an error when this app typechecks.
declare const ctx: MutationCtx;
declare const approvalId: Id<"approvals">;
declare const documentId: Id<"documents">;

export async function writes() {
  // @ts-expect-error approving by hand: the decision belongs to its machine
  await ctx.db.patch("approvals", approvalId, { state: { kind: "approved", decidedAt: 1 } });
  // @ts-expect-error approvals are created by the review's step
  await ctx.db.insert("approvals", { documentId, round: 1, approverId: "ana", state: { kind: "pending" } });
  // Still allowed: both fields drive the join or permissions but aren't protected.
  await ctx.db.patch("approvals", approvalId, { round: 2, approverId: "mallory" });
  // @ts-expect-error REQUEST belongs to the review, even create can't send it
  await approval.create(ctx, { documentId, round: 1, approverId: "mallory" }, { type: "REQUEST" });
}

export async function callers() {
  // @ts-expect-error a round is closed by the review's link, not by a caller
  await approval.send(ctx, approvalId, { type: "ROUND_CLOSED" });
  // @ts-expect-error an approval's decision reaches the review only by a link
  await review.send(ctx, documentId, { type: "APPROVED" });
}

type SubmitArgs = Parameters<typeof review.implementation.effects.submit>[1];
declare const create: SubmitArgs["create"];
create(approval, { documentId, round: 1, approverId: "ana" }, { type: "REQUEST" });
// @ts-expect-error only the child's start event is allowed
create(approval, { documentId, round: 1, approverId: "ana" }, { type: "APPROVE" });
// @ts-expect-error the review didn't declare creates: "review"
create(review, { ownerId: "ana", title: "Budget" }, { type: "CREATE" });

// Regressions from v3: neither a link's target ID nor its payload is typed
// against its receiver. These compile; approval.test.ts pins the runtime check.
type RejectionLink = (typeof approval.implementation.links)["review.REJECTED"];
export const wrongTarget: RejectionLink["targets"] = () => approvalId;
export const missingReason: NonNullable<RejectionLink["payload"]> = () => ({ approverId: "ben" });
type CloseLink = (typeof review.implementation.links)["approval.ROUND_CLOSED"];
export const wrongFanOut: CloseLink["targets"] = () => [documentId];

// The receiver still gets typed event data and the sender's machine name.
type RejectArgs = Parameters<typeof review.implementation.effects.reject>[1];
export const reason = (args: RejectArgs): string => args.event.reason;
export const sender = (args: RejectArgs): "approval" => args.from.machine;

// The sender's machine name is typed, its ID still needs normalization to use as an ID.
export function senderId(args: RejectArgs) {
  // @ts-expect-error from.id is string, not Id<"approvals">
  const id: Id<"approvals"> = args.from.id;
  return id;
}
