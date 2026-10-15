import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query, type QueryCtx } from "../_generated/server";
import { mutation, type MutationCtx } from "../functions";
import { actorOf } from "../lib/auth";
import { approval, MAX_APPROVERS } from "./approval";
import { review } from "./review";

// Document approval's endpoints: the owner's and the approvers'.

export const createDocument = mutation({
  args: { title: v.string() },
  handler: async (ctx, { title }) => await review.create(ctx, { ownerId: (await actorOf(ctx)).id, title }),
});

export const submit = mutation({
  args: { documentId: v.id("documents"), approvers: v.array(v.string()) },
  handler: async (ctx, { documentId, approvers }) =>
    await review.send(ctx, documentId, { type: "SUBMIT", approvers }, { actor: await actorOf(ctx) }),
});

// An approver's decision on the document's current round. The approval to
// send it to is found by who's asking; its guard checks that again.
export const decide = mutation({
  args: {
    documentId: v.id("documents"),
    decision: v.union(
      v.object({ type: v.literal("APPROVE") }),
      v.object({ type: v.literal("REJECT"), reason: v.string() }),
    ),
  },
  handler: async (ctx, { documentId, decision }) => {
    const actor = await actorOf(ctx);
    const mine = (await currentRound(ctx, documentId)).find((row) => row.decision.approverId === actor.id);
    if (!mine)
      throw new ConvexError({ code: "NOT_FOUND", message: "You're not an approver in this document's review." });
    const result = await approval.send(ctx, mine._id, decision, { actor });
    // A rejection ended the round. The machine can't tell many rows, so the
    // other approvals are closed here, in the same transaction. Any other
    // code that rejects has to remember this too.
    if (result.status === "transitioned" && result.sent.some((sent) => sent.machine === "review" && sent.to === "rejected"))
      for (const other of await currentRound(ctx, documentId, mine.round))
        if (other.decision.status === "pending" || other.decision.status === "escalated")
          await approval.send(ctx, other._id, { type: "ROUND_CLOSED" });
    return result;
  },
});

export const reassign = mutation({
  args: { approvalId: v.id("approvals"), approverId: v.string() },
  handler: async (ctx, { approvalId, approverId }) =>
    await approval.send(ctx, approvalId, { type: "REASSIGN", approverId }, { actor: await actorOf(ctx) }),
});

// What's waiting for me: an index into each state's own data.
export const waitingForMe = query({
  args: {},
  handler: async (ctx) => {
    const actor = await actorOf(ctx);
    const rows = [];
    for (const status of ["pending", "escalated"] as const)
      rows.push(
        ...(await ctx.db
          .query("approvals")
          .withIndex("by_approver", (q) => q.eq("decision.approverId", actor.id).eq("decision.status", status))
          .take(50)),
      );
    return rows.map((row) => ({ approvalId: row._id, documentId: row.documentId, status: row.decision.status }));
  },
});

export const nextSteps = query({
  args: { documentId: v.id("documents") },
  handler: async (ctx, { documentId }) => await review.inspect(ctx, documentId, { actor: await actorOf(ctx) }),
});

// The approvals of the document's round in review (or of `round`).
async function currentRound(ctx: QueryCtx | MutationCtx, documentId: Id<"documents">, round?: number) {
  const document = await ctx.db.get("documents", documentId);
  const current = round ?? (document?.review.status === "in_review" ? document.review.round : undefined);
  if (current === undefined) return [];
  return await ctx.db
    .query("approvals")
    .withIndex("by_document_round", (q) => q.eq("documentId", documentId).eq("round", current))
    .take(MAX_APPROVERS);
}
