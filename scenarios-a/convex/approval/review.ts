import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import { signedInAs } from "../lib/auth";
import schema from "../schema";
import { approval, MAX_APPROVERS, roundOf } from "./approval";

// A document's review, on `documents.state`. Submitting creates one approval
// row per approver, declared with its machine and REQUEST start event;
// the effect uses its supplied `create`.
// each decision comes back as a link from it. The join: APPROVED moves the
// document only when every approval of the round is approved (a guard that
// reads them); REJECTED reads the deciding approval for its reason,
// and closes the round's other approvals with one fan-out link. Those that
// have decided already refuse it, the rejection stands, and their refusals
// are recorded in the review's history.

// From draft, or from rejected as the next round.
const submit = { to: "in_review", guard: "hasApprovers", effect: "submit", creates: { machine: "approval", event: "REQUEST" } } as const;

export const review = defineMachine(
  schema,
  {
    name: "review",
    table: "documents",
    callers: { owner: "Only the document's owner can do that." },
    events: {
      owner: { CREATE: {}, SUBMIT: { approvers: v.array(v.string()) } },
      // Only an approval's links can deliver these.
      approval: { APPROVED: {}, REJECTED: {} },
    },
    guards: {
      hasApprovers: `Name between 1 and ${MAX_APPROVERS} approvers, each once.`,
      allApproved: "Other approvers still have to decide.",
    },

    states: {
      start: { on: { CREATE: { to: "draft" } } },
      draft: { on: { SUBMIT: submit } },
      in_review: {
        on: {
          APPROVED: [
            { to: "approved", guard: "allApproved", effect: "approve" },
            // Stays: nothing changes but the history.
            {},
          ],
          REJECTED: {
            to: "rejected",
            effect: "reject",
            sends: [{ machine: "approval", event: "ROUND_CLOSED", onRefused: "ignore" }],
          },
        },
      },
      approved: {},
      rejected: { on: { SUBMIT: submit } },
    },
  },
  {
    callers: { owner: signedInAs("ownerId") },
    guards: {
      hasApprovers: (_ctx, { event }) =>
        event.approvers.length > 0 && event.approvers.length <= MAX_APPROVERS && new Set(event.approvers).size === event.approvers.length,
      allApproved: async (ctx, { id, state }) => (await roundOf(ctx.db, id, state.round)).every((item) => item.state.kind === "approved"),
    },
    effects: {
      submit: async (_ctx, { id, state, event, create }) => {
        const round = state.kind === "rejected" ? state.round + 1 : 1;
        for (const approverId of event.approvers) await create(approval, { documentId: id, round, approverId }, { type: "REQUEST" });
        return { kind: "in_review", round, submittedAt: Date.now() };
      },
      approve: async (_ctx, { state }) => ({ kind: "approved", round: state.round, approvedAt: Date.now() }),
      reject: async (ctx, { state, from }) => {
        const id = ctx.db.normalizeId("approvals", from.id);
        const decision = id && (await ctx.db.get("approvals", id));
        if (!decision || decision.state.kind !== "rejected") throw new Error("Rejecting approval is missing its decision.");
        return {
          kind: "rejected",
          round: state.round,
          rejectedBy: decision.approverId,
          reason: decision.state.reason,
          rejectedAt: Date.now(),
        };
      },
    },
    links: {
      // The round's other approvals: a fan-out, found by a query.
      "approval.ROUND_CLOSED": async ({ db, id, next }) =>
        (await roundOf(db, id, next.round)).filter((item) => item.approverId !== next.rejectedBy).map((item) => item._id),
    },
  },
);
