import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { identityOf } from "../lib/auth";
import { defineMachine } from "../machines";
import { approval } from "./approval";
import { MAX_APPROVERS } from "./states";

// A document's review, on `documents.state`. Submitting creates one approval
// row per approver (`creates: "approval"`), and each decision comes back as a
// link from it. The join: APPROVED moves the document only when every
// approval of the round is approved (a guard that reads them); REJECTED
// moves it at once, with the reason in its payload, and closes the round's
// other approvals with one fan-out link. Those that have decided already
// refuse it, and the rejection stands.

export const review = defineMachine(
  {
    name: "review",
    table: "documents",
    initial: "draft",
    events: {
      public: { SUBMIT: { approvers: v.array(v.string()) } },
      // Only an approval's links can deliver these.
      approval: { APPROVED: {}, REJECTED: { approverId: v.string(), reason: v.string() } },
    },
    guards: {
      isOwner: "Only the document's owner can submit it.",
      hasApprovers: `Name between 1 and ${MAX_APPROVERS} approvers, each once.`,
      allApproved: "Other approvers still have to decide.",
    },

    groups: {
      editable: {
        label: "Can be submitted",
        states: ["draft", "rejected"],
        on: {
          SUBMIT: {
            to: "in_review",
            guard: ["isOwner", "hasApprovers"],
            effect: "submit",
            creates: "approval",
            label: "Submit",
          },
        },
      },
    },

    states: {
      draft: { label: "Draft" },
      in_review: {
        label: "In review",
        on: {
          APPROVED: [
            { to: "approved", guard: "allApproved", effect: "approve", label: "Last approval" },
            // Stays: nothing changes but the history.
            { label: "Others still to decide" },
          ],
          REJECTED: { to: "rejected", effect: "reject", sends: "approval.ROUND_CLOSED", label: "Rejected" },
        },
      },
      approved: { label: "Approved" },
      rejected: { label: "Rejected" },
    },
  },
  {
    guards: {
      isOwner: async (ctx, { row }) => (await identityOf(ctx))?.id === row.ownerId,
      hasApprovers: (_ctx, { event }) =>
        event.approvers.length > 0 &&
        event.approvers.length <= MAX_APPROVERS &&
        new Set(event.approvers).size === event.approvers.length,
      allApproved: async (ctx, { id, state }) =>
        (await roundOf(ctx, id, state.round)).every((item) => item.state.kind === "approved"),
    },
    effects: {
      submit: async (ctx, { id, state, event }) => {
        const round = state.kind === "rejected" ? state.round + 1 : 1;
        for (const approverId of event.approvers)
          await approval.create(ctx, { documentId: id, round, state: { kind: "pending", approverId } });
        return { round, submittedAt: Date.now() };
      },
      approve: async (_ctx, { state }) => ({ round: state.round, approvedAt: Date.now() }),
      reject: async (ctx, { id, state, event, send }) => {
        const others = (await roundOf(ctx, id, state.round)).filter((item) => item.state.approverId !== event.approverId);
        send(
          approval,
          others.map((item) => item._id),
          { type: "ROUND_CLOSED" },
        );
        return { round: state.round, rejectedBy: event.approverId, reason: event.reason, rejectedAt: Date.now() };
      },
    },
    history: { keep: 200 },
  },
);

/** One round's approvals. */
export async function roundOf(ctx: QueryCtx, documentId: Id<"documents">, round: number) {
  return await ctx.db
    .query("approvals")
    .withIndex("by_document_round", (q) => q.eq("documentId", documentId).eq("round", round))
    .take(MAX_APPROVERS);
}
