import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { mutation, type MutationCtx } from "../functions";
import { post } from "./post";
import { revision } from "./revision";

// Publishing's endpoints.

// A post is born by CREATE, and its first revision by the EDIT after it: a
// start transition can't create a row. Then the draft gets its body, which
// is app data.
export const createPost = mutation({
  args: { title: v.string(), slug: v.string(), body: v.string(), event: v.optional(post.startEvents.anyone) },
  handler: async (ctx, { title, slug, body, event }) => {
    const created = await post.create(ctx, { title, slug }, event ?? { type: "CREATE" });
    const edited = await post.send(ctx, created.id, { type: "EDIT" });
    const revisionId = edited.created.revisions?.[0];
    if (!revisionId) throw new Error("The first revision was not opened.");
    await writeDraft(ctx, revisionId, title, body);
    return { postId: created.id, revisionId };
  },
});

// Content is app data, so the write guard doesn't cover it. Only a draft can
// change, and that rule lives here, not in the machine.
export const editRevision = mutation({
  args: { revisionId: v.id("revisions"), title: v.string(), body: v.string() },
  handler: async (ctx, { revisionId, title, body }) => await writeDraft(ctx, revisionId, title, body),
});

async function writeDraft(ctx: MutationCtx, revisionId: Id<"revisions">, title: string, body: string) {
  const row = await ctx.db.get("revisions", revisionId);
  if (row?.state.kind !== "draft") throw new ConvexError({ code: "NOT_A_DRAFT", message: "Only a draft can be edited." });
  await ctx.db.patch("revisions", revisionId, {
    title, body, contentVersion: (row.contentVersion ?? 0) + 1,
  });
}

// EDIT hands back the revision it started.
export const sendToPost = mutation({
  args: { postId: v.id("posts"), event: post.events.anyone },
  handler: async (ctx, { postId, event }) => {
    const result = await post.send(ctx, postId, event);
    return { ...result, revisionId: event.type === "EDIT" ? result.created.revisions![0] : undefined };
  },
});

// This example lets anyone review a draft. In an app, check access before
// returning its text and again before comparing versions in submitReviewed.
export const readDraft = query({
  args: { revisionId: v.id("revisions") },
  handler: async (ctx, { revisionId }) => {
    const row = await ctx.db.get("revisions", revisionId);
    if (row?.state.kind !== "draft") return null;
    return { title: row.title, body: row.body, contentVersion: row.contentVersion ?? 0 };
  },
});

export const submitReviewed = mutation({
  args: { revisionId: v.id("revisions"), expectedVersion: v.number() },
  handler: async (ctx, { revisionId, expectedVersion }) => {
    const draft = await ctx.db.get("revisions", revisionId);
    if (!draft) throw new Error("Draft not found");
    if ((draft.contentVersion ?? 0) !== expectedVersion) {
      return { status: "stale" as const };
    }
    return await revision.trySend(ctx, revisionId, { type: "SUBMIT" });
  },
});

export const sendToRevision = mutation({
  args: { revisionId: v.id("revisions"), event: revision.events.anyone },
  handler: async (ctx, { revisionId, event }) => {
    if (event.type === "SUBMIT") throw new ConvexError({ code: "VERSION_REQUIRED", message: "Use submitReviewed with the version you read." });
    return await revision.send(ctx, revisionId, event);
  },
});

export const revisionSteps = query({
  args: { revisionId: v.id("revisions") },
  handler: async (ctx, { revisionId }) => await revision.inspect(ctx, revisionId),
});
