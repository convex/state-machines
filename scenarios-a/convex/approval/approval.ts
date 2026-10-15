import { v } from "convex/values";
import { identityOf } from "../lib/auth";
import { defineMachine } from "../machines";
import { review, roundOf } from "./review";

// One approver's decision on one review round, on `approvals.state`. The
// document's review (review.ts) creates one per approver when it's
// submitted, and each decision tells the document with a link.
//
// Who may decide is in the state's own data (`approverId`), so only that
// person's APPROVE or REJECT passes the guard, and REASSIGN changes it. The
// end of a round comes from the review's link (ROUND_CLOSED), which no
// caller can send.

export const ESCALATE_AFTER_MS = 48 * 60 * 60 * 1000;

export const approval = defineMachine(
  {
    name: "approval",
    table: "approvals",
    initial: "pending",
    events: {
      public: { APPROVE: {}, REJECT: { reason: v.string() }, REASSIGN: { approverId: v.string() } },
      review: { ROUND_CLOSED: {} },
    },
    guards: {
      isApprover: "Only the assigned approver can decide.",
      canReassign: "Only the document's owner or an admin can reassign an approval.",
      notOnRound: "They're already an approver in this round.",
    },

    groups: {
      undecided: {
        label: "Waiting for a decision",
        states: ["pending", "escalated"],
        on: {
          APPROVE: { to: "approved", guard: "isApprover", effect: "approve", sends: "review.APPROVED", label: "Approve" },
          REJECT: { to: "rejected", guard: "isApprover", effect: "reject", sends: "review.REJECTED", label: "Reject" },
          // Back to pending: a fresh 48 hours.
          REASSIGN: { to: "pending", guard: ["canReassign", "notOnRound"], effect: "reassign", label: "Reassign" },
          ROUND_CLOSED: { to: "cancelled", effect: "close", label: "Round over" },
        },
      },
    },

    states: {
      pending: {
        label: "Pending",
        timers: { OVERDUE: { after: ESCALATE_AFTER_MS } },
        on: { OVERDUE: { to: "escalated", effect: "escalate", label: "No decision in 48 hours" } },
      },
      escalated: { label: "Escalated" },
      approved: { label: "Approved" },
      rejected: { label: "Rejected" },
      cancelled: { label: "Not needed" },
    },
  },
  {
    guards: {
      isApprover: async (ctx, { state }) => (await identityOf(ctx))?.id === state.approverId,
      canReassign: async (ctx, { row }) => {
        const actor = await identityOf(ctx);
        const document = await ctx.db.get("documents", row.documentId);
        return !!actor && (actor.id === document?.ownerId || actor.roles.includes("admin"));
      },
      notOnRound: async (ctx, { row, event }) =>
        (await roundOf(ctx, row.documentId, row.round)).every((other) => other.state.approverId !== event.approverId),
    },
    effects: {
      approve: async (_ctx, { row, state, send }) => {
        send(review, row.documentId, { type: "APPROVED" });
        return { approverId: state.approverId, decidedAt: Date.now() };
      },
      reject: async (_ctx, { row, state, event, send }) => {
        send(review, row.documentId, { type: "REJECTED", approverId: state.approverId, reason: event.reason });
        return { approverId: state.approverId, reason: event.reason, decidedAt: Date.now() };
      },
      reassign: async (ctx, { row, event }) => {
        const document = (await ctx.db.get("documents", row.documentId))!;
        await ctx.db.insert("notifications", { to: event.approverId, text: `Please review "${document.title}".` });
        return { approverId: event.approverId };
      },
      escalate: async (ctx, { row, state }) => {
        const document = (await ctx.db.get("documents", row.documentId))!;
        await ctx.db.insert("notifications", {
          to: document.ownerId,
          text: `${state.approverId} hasn't decided on "${document.title}" in 48 hours.`,
        });
        return { approverId: state.approverId, escalatedAt: Date.now() };
      },
      close: async (_ctx, { state }) => ({ approverId: state.approverId, cancelledAt: Date.now() }),
    },
  },
);
