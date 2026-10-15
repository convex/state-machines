import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { defineMachine } from "../machines";

// One approver's decision on one review round, on `approvals.decision`. The
// document's review (review.ts) starts one per approver when it's submitted,
// and each decision tells the document (`sends` via `documentId`).
//
// Who may decide is in the state's own data (`approverId`), so only that
// person's APPROVE or REJECT passes the guard, and REASSIGN changes it.

export const ESCALATE_AFTER_MS = 48 * 60 * 60 * 1000;
export const MAX_APPROVERS = 20;

const toReview = (event: "APPROVED" | "REJECTED") =>
  ({ machine: "review", event, to: "documentId" }) as const;

export const approval = defineMachine({
  id: "approval",
  name: "An approver's decision",
  description: "One approver, one round. Escalates after 48 hours.",
  table: "approvals",
  field: "decision",
  initial: "pending",

  events: {
    APPROVE: {},
    REJECT: { reason: v.string() },
    REASSIGN: { approverId: v.string() },
    // Sent by the endpoint that rejected the document, to the round's other
    // approvals. A link can only tell one row, so it's a caller event, and
    // its guard refuses it while the round is open.
    ROUND_CLOSED: {},
  },

  guards: {
    isApprover: { description: "Only the assigned approver can decide." },
    roundOpen: { description: "This review round is over." },
    canReassign: { description: "Only the document's owner or an admin can reassign an approval." },
    notOnRound: { description: "They're already an approver in this round.", needsPayload: true },
    roundOver: { description: "The review round is still open." },
  },
  effects: {
    approve: { returns: "approved", description: "Notes the approval." },
    reject: { returns: "rejected", description: "Keeps the reason." },
    reassign: { returns: "pending", description: "Hands it to someone else, with a fresh 48 hours." },
    escalate: { returns: "escalated", description: "Tells the document's owner it's overdue." },
    close: { returns: "cancelled", description: "Another approver rejected, so this decision isn't needed." },
  },

  groups: {
    undecided: {
      label: "Waiting for a decision",
      states: ["pending", "escalated"],
      on: {
        APPROVE: {
          to: "approved",
          guard: ["isApprover", "roundOpen"],
          effect: "approve",
          sends: toReview("APPROVED"),
          label: "Approve",
        },
        REJECT: {
          to: "rejected",
          guard: ["isApprover", "roundOpen"],
          effect: "reject",
          sends: toReview("REJECTED"),
          label: "Reject",
        },
        REASSIGN: { to: "pending", guard: ["canReassign", "notOnRound"], effect: "reassign", label: "Reassign" },
        ROUND_CLOSED: { to: "cancelled", guard: "roundOver", effect: "close", label: "Round over" },
      },
    },
  },

  states: {
    pending: {
      label: "Pending",
      after: { ms: ESCALATE_AFTER_MS, to: "escalated", effect: "escalate", label: "No decision in 48 hours" },
    },
    escalated: { label: "Escalated", description: "Overdue. The owner was told." },
    approved: { label: "Approved", final: true },
    rejected: { label: "Rejected", final: true },
    cancelled: { label: "Not needed", final: true },
  },
}).implement({
  guards: {
    isApprover: (_ctx, { state, actor }) => actor?.id === state.approverId,
    roundOpen: async (ctx, { row }) => await isOpen(ctx, row),
    canReassign: async (ctx, { row, actor }) => {
      const document = await ctx.db.get("documents", row.documentId);
      return actor?.id === document?.ownerId || !!actor?.roles?.includes("admin");
    },
    notOnRound: async (ctx, { row, event }) => {
      const round = await ctx.db
        .query("approvals")
        .withIndex("by_document_round", (q) => q.eq("documentId", row.documentId).eq("round", row.round))
        .take(MAX_APPROVERS);
      return round.every((other) => other.decision.approverId !== event.approverId);
    },
    roundOver: async (ctx, { row }) => !(await isOpen(ctx, row)),
  },
  effects: {
    approve: async (_ctx, { state }) => ({ approverId: state.approverId, decidedAt: Date.now() }),
    reject: async (_ctx, { state, event }) => ({
      approverId: state.approverId,
      reason: event.reason,
      decidedAt: Date.now(),
    }),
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
});

// The approval's round is the document's current one, still in review.
async function isOpen(ctx: QueryCtx, row: Doc<"approvals">) {
  const document = await ctx.db.get("documents", row.documentId);
  return document?.review.status === "in_review" && document.review.round === row.round;
}
