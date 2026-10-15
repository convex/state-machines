import { ConvexError, v } from "convex/values";
import type { SendResult } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { mutation } from "../functions";
import { post } from "./post";
import { revision } from "./revision";

// Publishing's endpoints.

// A post and its first revision. Neither is inside the other's step, so
// both are plain creates.
export const createPost = mutation({
  args: { title: v.string(), slug: v.string(), body: v.string() },
  handler: async (ctx, { title, slug, body }) => {
    const postId = await post.create(ctx, { title, slug, state: { kind: "draft" } });
    const revisionId = await revision.create(ctx, { postId, number: 1, title, body, state: { kind: "draft" } });
    return { postId, revisionId };
  },
});

// Content is app data, so the write guard doesn't cover it. Only a draft can
// change, and that rule lives here, not in the machine.
export const editRevision = mutation({
  args: { revisionId: v.id("revisions"), title: v.string(), body: v.string() },
  handler: async (ctx, { revisionId, title, body }) => {
    const row = await ctx.db.get("revisions", revisionId);
    if (row?.state.kind !== "draft")
      throw new ConvexError({ code: "NOT_A_DRAFT", message: "Only a draft can be edited." });
    await ctx.db.patch("revisions", revisionId, { title, body });
  },
});

// EDIT hands back the revision it started.
export const sendToPost = mutation({
  args: { postId: v.id("posts"), event: post.publicEvents },
  handler: async (ctx, { postId, event }) => {
    const result = await post.send(ctx, postId, event);
    return { ...result, revisionId: started(result) };
  },
});

export const sendToRevision = mutation({
  args: { revisionId: v.id("revisions"), event: revision.publicEvents },
  handler: async (ctx, { revisionId, event }) => await revision.send(ctx, revisionId, event),
});

export const revisionSteps = query({
  args: { revisionId: v.id("revisions") },
  handler: async (ctx, { revisionId }) => await revision.inspect(ctx, revisionId),
});

function started(result: SendResult) {
  return result.status === "done"
    ? (result.created.find((item) => item.machine === "revision")?.id as Id<"revisions"> | undefined)
    : undefined;
}
