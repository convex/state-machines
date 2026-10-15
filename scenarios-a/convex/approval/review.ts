import { v } from "convex/values";
import { oneOf } from "../lib/oneOf";
import { defineMachine } from "../machines";
import { approval, MAX_APPROVERS } from "./approval";

// A document's review, on `documents.review`. Submitting starts one approval
// row per approver (`starts: "approval"`), and each decision comes back as a
// received event. The join: APPROVED moves the document only when every
// approval of the round is approved (a guard that reads them); REJECTED
// moves it at once.
//
// Links deliver an event's type and nothing else, so the reject effect reads
// the reason off the approval that sent it (`sender`). Closing the round's
// other approvals is a send to many rows, which a link can't do, so the
// endpoint that rejected does it, in the same transaction (approvals.ts).

export const review = defineMachine({
  id: "review",
  name: "Document review",
  description: "Approved when every approver approves, rejected as soon as one rejects.",
  table: "documents",
  field: "review",
  rev: "reviewRev",
  initial: "draft",

  events: { SUBMIT: { approvers: v.array(v.string()) } },
  receives: {
    APPROVED: { from: "approval" },
    REJECTED: { from: "approval" },
  },

  guards: {
    isOwner: { description: "Only the document's owner can submit it." },
    hasApprovers: {
      description: `Name between 1 and ${MAX_APPROVERS} approvers, each once.`,
      needsPayload: true,
    },
    allApproved: { description: "Other approvers still have to decide." },
  },
  effects: {
    submit: { returns: "in_review", description: "Starts a round: one approval per approver." },
    approve: { returns: "approved", description: "Every approver approved." },
    reject: { returns: "rejected", description: "Keeps who rejected it, and why." },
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
          starts: "approval",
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
        APPROVED: oneOf(
          { to: "approved", guard: "allApproved", effect: "approve", label: "Last approval" },
          // Stays: a step that changes nothing but the rev and the history.
          { label: "Others still to decide" },
        ),
        REJECTED: { to: "rejected", effect: "reject", label: "Rejected" },
      },
    },
    approved: { label: "Approved", final: true },
    rejected: { label: "Rejected", description: "It can be changed and submitted again." },
  },
}).implement({
  guards: {
    isOwner: (_ctx, { row, actor }) => actor?.id === row.ownerId,
    hasApprovers: (_ctx, { event }) =>
      event.approvers.length > 0 &&
      event.approvers.length <= MAX_APPROVERS &&
      new Set(event.approvers).size === event.approvers.length,
    allApproved: async (ctx, { id, state }) => {
      const round = await ctx.db
        .query("approvals")
        .withIndex("by_document_round", (q) => q.eq("documentId", id).eq("round", state.round))
        .take(MAX_APPROVERS);
      return round.every((item) => item.decision.status === "approved");
    },
  },
  effects: {
    submit: async (ctx, { id, state, event }) => {
      const round = state.status === "rejected" ? state.round + 1 : 1;
      for (const approverId of event.approvers)
        await approval.create(ctx, { documentId: id, round }, { approverId });
      return { round, submittedAt: Date.now() };
    },
    approve: async (_ctx, { state }) => ({ round: state.round, approvedAt: Date.now() }),
    reject: async (ctx, { state, sender }) => {
      // The sender's ID is a plain string: normalise it to the table's ID.
      const approvalId = sender && ctx.db.normalizeId("approvals", sender.id);
      const decision = approvalId && (await ctx.db.get("approvals", approvalId))?.decision;
      if (decision?.status !== "rejected") throw new Error("REJECTED came from an approval that isn't rejected.");
      return { round: state.round, rejectedBy: decision.approverId, reason: decision.reason, rejectedAt: Date.now() };
    },
  },
  history: { keep: 200 },
});
