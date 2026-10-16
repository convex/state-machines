import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query, type QueryCtx } from "../_generated/server";
import { mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { approval, roundOf } from "./approval";
import { review } from "./review";

// Document approval's endpoints: the owner's and the approvers'. None of
// them finishes a step: a rejection's fan-out is the review machine's, and
// who may do what is the machines' roles.

export const createDocument = mutation({
  returns: review.results.create,
  args: { event: v.optional(review.startEvents.owner), title: v.string() },
  handler: async (ctx, { event, title }) => await review.create(ctx, { ownerId: (await actorOf(ctx)).id, title }, event ?? { type: "CREATE" }),
});

export const submit = mutation({
  returns: review.results.send,
  args: { documentId: v.id("documents"), approvers: v.array(v.string()) },
  handler: async (ctx, { documentId, approvers }) => await review.send(ctx, documentId, { type: "SUBMIT", approvers }),
});

// An approver's decision on the document's current round. The approval to
// send it to is found by who's asking; its role checks that again.
export const decide = mutation({
  returns: approval.results.send,
  args: { documentId: v.id("documents"), decision: approval.events.approver },
  handler: async (ctx, { documentId, decision }) => {
    const actor = await actorOf(ctx);
    const mine = (await currentRound(ctx, documentId)).find((row) => row.approverId === actor.id);
    if (!mine) throw new ConvexError({ code: "NOT_FOUND", message: "You're not an approver in this document's review." });
    return await approval.send(ctx, mine._id, decision);
  },
});

export const reassign = mutation({
  returns: approval.results.send,
  args: { approvalId: v.id("approvals"), approverId: v.string() },
  handler: async (ctx, { approvalId, approverId }) => await approval.send(ctx, approvalId, { type: "REASSIGN", approverId }),
});

// What's waiting for me.
export const waitingForMe = query({
  args: {},
  handler: async (ctx) => {
    const actor = await actorOf(ctx);
    const rows = [];
    for (const kind of ["pending", "escalated"] as const)
      rows.push(
        ...(await ctx.db
          .query("approvals")
          .withIndex("by_approver", (q) => q.eq("approverId", actor.id).eq("state.kind", kind))
          .take(50)),
      );
    return rows.map((row) => ({ approvalId: row._id, documentId: row.documentId, kind: row.state.kind }));
  },
});

export const nextSteps = query({
  returns: review.results.inspect,
  args: { documentId: v.id("documents") },
  handler: async (ctx, { documentId }) => await review.inspect(ctx, documentId),
});

// The approvals of the document's round in review.
async function currentRound(ctx: QueryCtx, documentId: Id<"documents">) {
  const document = await ctx.db.get("documents", documentId);
  return document?.state.kind === "in_review" ? await roundOf(ctx.db, documentId, document.state.round) : [];
}
