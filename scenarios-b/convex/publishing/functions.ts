import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import { post } from "./post";
import { revision } from "./revision";

// Publishing's endpoints.

// A post and its first revision. Neither is inside the other's step, so
// both are plain creates.
export const createPost = mutation({
  args: { title: v.string(), slug: v.string(), body: v.string() },
  handler: async (ctx, { title, slug, body }) => {
    const postId = await post.create(ctx, { title, slug });
    const revisionId = await revision.create(ctx, { postId, number: 1, title, body });
    return { postId, revisionId };
  },
});

// Content is app data, so the write guard doesn't cover it. Only a draft can
// change, and that rule lives here, not in the machine.
export const editRevision = mutation({
  args: { revisionId: v.id("revisions"), title: v.string(), body: v.string() },
  handler: async (ctx, { revisionId, title, body }) => {
    const row = await ctx.db.get("revisions", revisionId);
    if (row?.state.status !== "draft")
      throw new ConvexError({ code: "NOT_A_DRAFT", message: "Only a draft can be edited." });
    await ctx.db.patch("revisions", revisionId, { title, body });
  },
});

export const sendToPost = mutation({
  args: { postId: v.id("posts"), event: post.eventValidator },
  handler: async (ctx, { postId, event }) => await post.send(ctx, postId, event),
});

export const sendToRevision = mutation({
  args: { revisionId: v.id("revisions"), event: revision.eventValidator },
  handler: async (ctx, { revisionId, event }) => await revision.send(ctx, revisionId, event),
});

// The scheduled publish (revision.ts schedules it). A delivery for a time
// that was changed, or a revision that left `scheduled`, is refused by the
// machine and does nothing.
export const publishDue = internalMutation({
  args: { revisionId: v.id("revisions"), publishAt: v.number() },
  handler: async (ctx, { revisionId, publishAt }) =>
    await revision.send(ctx, revisionId, { type: "PUBLISH_DUE", publishAt }, { actor: { id: "schedule" } }),
});

export const revisionSteps = query({
  args: { revisionId: v.id("revisions") },
  handler: async (ctx, { revisionId }) => await revision.inspect(ctx, revisionId),
});
