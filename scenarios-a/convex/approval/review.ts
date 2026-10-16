import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import { signedInAs } from "../lib/auth";
import schema from "../schema";
import { approval, MAX_APPROVERS, roundOf } from "./approval";

// A document's review, on `documents.state`. Submitting creates one approval
// row per approver (`creates: "approval"`, with the effect's `create`), and
// each decision comes back as a link from it. The join: APPROVED moves the
// document only when every approval of the round is approved (a guard that
// reads them); REJECTED moves it at once, with the reason in its payload,
// and closes the round's other approvals with one fan-out link. Those that
// have decided already refuse it, the rejection stands, and their refusals
// are recorded in the review's history.

// From draft, or from rejected as the next round.
const submit = { to: "in_review", guard: "hasApprovers", effect: "submit", creates: "approval", label: "Submit" } as const;

export const review = defineMachine(
  schema,
  {
    name: "review",
    table: "documents",
    callers: { owner: "Only the document's owner can do that." },
    events: {
      owner: { CREATE: {}, SUBMIT: { approvers: v.array(v.string()) } },
      // Only an approval's links can deliver these.
      approval: { APPROVED: {}, REJECTED: { approverId: v.string(), reason: v.string() } },
    },
    guards: {
      hasApprovers: `Name between 1 and ${MAX_APPROVERS} approvers, each once.`,
      allApproved: "Other approvers still have to decide.",
    },

    states: {
      start: { on: { CREATE: { to: "draft", label: "Create" } } },
      draft: { label: "Draft", on: { SUBMIT: submit } },
      in_review: {
        label: "In review",
        on: {
          APPROVED: [
            { to: "approved", guard: "allApproved", effect: "approve", label: "Last approval" },
            // Stays: nothing changes but the history.
            { label: "Others still to decide" },
          ],
          REJECTED: {
            to: "rejected",
            effect: "reject",
            sends: [{ machine: "approval", event: "ROUND_CLOSED", onRefused: "ignore" }],
            label: "Rejected",
          },
        },
      },
      approved: { label: "Approved" },
      rejected: { label: "Rejected", on: { SUBMIT: submit } },
    },
  },
  {
    callers: { owner: signedInAs("ownerId") },
    guards: {
      hasApprovers: (_ctx, { event }) =>
        event.approvers.length > 0 &&
        event.approvers.length <= MAX_APPROVERS &&
        new Set(event.approvers).size === event.approvers.length,
      allApproved: async (ctx, { id, state }) =>
        (await roundOf(ctx.db, id, state.round)).every((item) => item.state.kind === "approved"),
    },
    effects: {
      submit: async (_ctx, { id, state, event, create }) => {
        const round = state.kind === "rejected" ? state.round + 1 : 1;
        for (const approverId of event.approvers) await create(approval, { documentId: id, round, approverId }, { type: "REQUEST" });
        return { kind: "in_review", round, submittedAt: Date.now() };
      },
      approve: async (_ctx, { state }) => ({ kind: "approved", round: state.round, approvedAt: Date.now() }),
      reject: async (_ctx, { state, event }) => ({
        kind: "rejected",
        round: state.round,
        rejectedBy: event.approverId,
        reason: event.reason,
        rejectedAt: Date.now(),
      }),
    },
    links: {
      // The round's other approvals: a fan-out, found by a query.
      "approval.ROUND_CLOSED": {
        to: async ({ db, id, state, event }) =>
          (await roundOf(db, id, state.round)).filter((item) => item.approverId !== event.approverId).map((item) => item._id),
      },
    },
  },
);
