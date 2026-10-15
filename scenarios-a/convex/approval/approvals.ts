import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query, type QueryCtx } from "../_generated/server";
import { mutation } from "../functions";
import { actorOf } from "../lib/auth";
import { approval } from "./approval";
import { review, roundOf } from "./review";

// Document approval's endpoints: the owner's and the approvers'. None of
// them finishes a step: a rejection's fan-out is the review machine's.

export const createDocument = mutation({
  args: { title: v.string() },
  handler: async (ctx, { title }) =>
    await review.create(ctx, { ownerId: (await actorOf(ctx)).id, title, state: { kind: "draft" } }),
});

export const submit = mutation({
  args: { documentId: v.id("documents"), approvers: v.array(v.string()) },
  handler: async (ctx, { documentId, approvers }) => await review.send(ctx, documentId, { type: "SUBMIT", approvers }),
});

// An approver's decision on the document's current round. The approval to
// send it to is found by who's asking; its guard checks that again.
export const decide = mutation({
  args: {
    documentId: v.id("documents"),
    decision: v.union(v.object({ type: v.literal("APPROVE") }), v.object({ type: v.literal("REJECT"), reason: v.string() })),
  },
  handler: async (ctx, { documentId, decision }) => {
    const actor = await actorOf(ctx);
    const mine = (await currentRound(ctx, documentId)).find((row) => row.state.approverId === actor.id);
    if (!mine) throw new ConvexError({ code: "NOT_FOUND", message: "You're not an approver in this document's review." });
    return await approval.send(ctx, mine._id, decision);
  },
});

export const reassign = mutation({
  args: { approvalId: v.id("approvals"), approverId: v.string() },
  handler: async (ctx, { approvalId, approverId }) =>
    await approval.send(ctx, approvalId, { type: "REASSIGN", approverId }),
});

// What's waiting for me: an index into each state's own data.
export const waitingForMe = query({
  args: {},
  handler: async (ctx) => {
    const actor = await actorOf(ctx);
    const rows = [];
    for (const kind of ["pending", "escalated"] as const)
      rows.push(
        ...(await ctx.db
          .query("approvals")
          .withIndex("by_approver", (q) => q.eq("state.approverId", actor.id).eq("state.kind", kind))
          .take(50)),
      );
    return rows.map((row) => ({ approvalId: row._id, documentId: row.documentId, kind: row.state.kind }));
  },
});

export const nextSteps = query({
  args: { documentId: v.id("documents") },
  handler: async (ctx, { documentId }) => await review.inspect(ctx, documentId),
});

// The approvals of the document's round in review.
async function currentRound(ctx: QueryCtx, documentId: Id<"documents">) {
  const document = await ctx.db.get("documents", documentId);
  return document?.state.kind === "in_review" ? await roundOf(ctx, documentId, document.state.round) : [];
}
