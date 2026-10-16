import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { identityOf, signedInAs } from "../lib/auth";
import schema from "../schema";

// One approver's decision on one review round, on `approvals.state`. Only
// the document's review (review.ts) creates one, when it's submitted: the
// start event REQUEST comes from the review machine, so no caller can add
// an approver. Each decision tells the document with a link.
//
// Who may decide is the `approver` role: the signed-in user is the row's
// `approverId`. REASSIGN changes it, and the owner or an admin sends it. The
// end of a round comes from the review's link (ROUND_CLOSED).

export const ESCALATE_AFTER_MS = 48 * 60 * 60 * 1000;
/** The most approvers a round can have. */
export const MAX_APPROVERS = 20;

// While nobody has decided, pending or escalated.
const undecided = {
  APPROVE: { to: "approved", effect: "approve", sends: [{ machine: "review", event: "APPROVED" }], label: "Approve" },
  REJECT: { to: "rejected", effect: "reject", sends: [{ machine: "review", event: "REJECTED" }], label: "Reject" },
  // Back to pending, for someone else, with a fresh 48 hours.
  REASSIGN: { to: "pending", guard: "notOnRound", effect: "reassign", label: "Reassign" },
  ROUND_CLOSED: { to: "cancelled", effect: "close", label: "Round over" },
} as const;

export const approval = defineMachine(
  schema,
  {
    name: "approval",
    table: "approvals",
    callers: {
      approver: "Only the assigned approver can decide.",
      manager: "Only the document's owner or an admin can reassign an approval.",
    },
    events: {
      approver: { APPROVE: {}, REJECT: { reason: v.string() } },
      manager: { REASSIGN: { approverId: v.string() } },
      review: { REQUEST: {}, ROUND_CLOSED: {} },
    },
    guards: { notOnRound: "They're already an approver in this round." },

    states: {
      start: { on: { REQUEST: { to: "pending", effect: "request", label: "Requested" } } },
      pending: {
        label: "Pending",
        // At a time in the data, not `after`: REASSIGN goes back to pending,
        // and on v4 that's staying put, which wouldn't restart an `after` timer.
        timers: { OVERDUE: { at: "overdueAt" } },
        on: { ...undecided, OVERDUE: { to: "escalated", effect: "escalate", label: "No decision in 48 hours" } },
      },
      escalated: { label: "Escalated", on: undecided },
      approved: { label: "Approved" },
      rejected: { label: "Rejected" },
      cancelled: { label: "Not needed" },
    },
  },
  {
    callers: {
      approver: signedInAs("approverId"),
      manager: async (ctx, row) => {
        const actor = await identityOf(ctx);
        const document = await ctx.db.get("documents", row.documentId);
        return !!actor && (actor.id === document?.ownerId || actor.roles.includes("admin"));
      },
    },
    guards: {
      notOnRound: async (ctx, { row, event }) =>
        (await roundOf(ctx.db, row.documentId, row.round)).every((other) => other.approverId !== event.approverId),
    },
    effects: {
      request: async () => ({ kind: "pending", overdueAt: Date.now() + ESCALATE_AFTER_MS }),
      approve: async () => ({ kind: "approved", decidedAt: Date.now() }),
      reject: async (_ctx, { event }) => ({ kind: "rejected", reason: event.reason, decidedAt: Date.now() }),
      reassign: async (ctx, { id, row, event }) => {
        const document = (await ctx.db.get("documents", row.documentId))!;
        await ctx.db.patch("approvals", id, { approverId: event.approverId });
        await ctx.db.insert("notifications", { to: event.approverId, text: `Please review "${document.title}".` });
        return { kind: "pending", overdueAt: Date.now() + ESCALATE_AFTER_MS };
      },
      escalate: async (ctx, { row }) => {
        const document = (await ctx.db.get("documents", row.documentId))!;
        await ctx.db.insert("notifications", {
          to: document.ownerId,
          text: `${row.approverId} hasn't decided on "${document.title}" in 48 hours.`,
        });
        return { kind: "escalated", escalatedAt: Date.now() };
      },
      close: async () => ({ kind: "cancelled", cancelledAt: Date.now() }),
    },
    // Each decision tells the document; a rejection says who and why.
    links: {
      "review.APPROVED": { to: ({ row }) => row.documentId },
      "review.REJECTED": {
        to: ({ row }) => row.documentId,
        payload: ({ row, event }) => ({ approverId: row.approverId, reason: event.reason }),
      },
    },
  },
);

/** One round's approvals. */
export async function roundOf(db: DatabaseReader, documentId: Id<"documents">, round: number) {
  return await db
    .query("approvals")
    .withIndex("by_document_round", (q) => q.eq("documentId", documentId).eq("round", round))
    .take(MAX_APPROVERS);
}
