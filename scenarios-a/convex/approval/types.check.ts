import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { defineMachine } from "../machines";
import { approval } from "./approval";
import { review } from "./review";

// Compile-time checks for scenario 3. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const approvalId: Id<"approvals">;
declare const documentId: Id<"documents">;

export async function writes() {
  // @ts-expect-error approving by hand: the decision belongs to its machine
  await ctx.db.patch("approvals", approvalId, { decision: { status: "approved", approverId: "ana", decidedAt: 1 } });
  // @ts-expect-error approvals are created by approval.create()
  await ctx.db.insert("approvals", { documentId, round: 1, decision: { status: "approved", approverId: "ana", decidedAt: 1 } });
  // Not caught: `round` is app data, and the join counts approvals by it.
  // Moving one to another round drops it from this round's join.
  await ctx.db.patch("approvals", approvalId, { round: 2 });
  // Not caught either: outside a step, create() isn't checked against any
  // `starts`, so any mutation can add an approver to a round in review.
  await approval.create(ctx, { documentId, round: 1 }, { approverId: "mallory" });
}

// Links carry the sender's ID as a plain string.
type RejectArgs = Parameters<typeof review.implementation.effects.reject>[1];
declare const args: RejectArgs;
// @ts-expect-error not an Id<"approvals">: the effect has to normalise it
export const senderId: Id<"approvals"> | undefined = args.sender?.id;

// A link names one row. There's no path for "every approval of this round",
// which is why the rejecting endpoint closes them itself.
const probe = {
  id: "reviewProbe",
  table: "documents",
  field: "review",
  initial: "draft",
  events: { SUBMIT: {} },
  effects: { submit: { returns: "in_review", description: "Submits it." } },
} as const;
const rest = { in_review: {}, approved: { final: true }, rejected: {} } as const;
defineMachine({
  ...probe,
  states: {
    draft: {
      on: {
        // @ts-expect-error "sends via approvals, which isn't a field here"
        SUBMIT: { to: "in_review", effect: "submit", sends: { machine: "approval", event: "ROUND_CLOSED", to: "approvals" } },
      },
    },
    ...rest,
  },
});

// Not caught: a link's `to` may be any field, even one that isn't an ID.
// This compiles, and at runtime asks for the approval whose ID is the title.
defineMachine({
  ...probe,
  states: {
    draft: {
      on: { SUBMIT: { to: "in_review", effect: "submit", sends: { machine: "approval", event: "ROUND_CLOSED", to: "title" } } },
    },
    ...rest,
  },
});
