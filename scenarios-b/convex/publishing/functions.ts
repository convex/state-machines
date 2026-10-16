import { ConvexError, v } from "convex/values";
import type { SendResult } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import { query } from "../_generated/server";
import { mutation, type MutationCtx } from "../functions";
import { post } from "./post";
import { revision } from "./revision";

// Publishing's endpoints.

// A post is born by CREATE, and its first revision by the EDIT after it: a
// start transition can't create a row. Then the draft gets its body, which
// is app data. Three calls where v3 had two plain creates.
export const createPost = mutation({
  args: { title: v.string(), slug: v.string(), body: v.string() },
  handler: async (ctx, { title, slug, body }) => {
    const created = await post.create(ctx, { title, slug }, { type: "CREATE" });
    if (created.status !== "done") throw new Error(`The post wasn't created: ${JSON.stringify(created)}`);
    const revisionId = started(await post.send(ctx, created.id, { type: "EDIT" }))!;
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
  await ctx.db.patch("revisions", revisionId, { title, body });
}

// EDIT hands back the revision it started.
export const sendToPost = mutation({
  args: { postId: v.id("posts"), event: post.events.anyone },
  handler: async (ctx, { postId, event }) => {
    const result = await post.send(ctx, postId, event);
    return { ...result, revisionId: started(result) };
  },
});

export const sendToRevision = mutation({
  args: { revisionId: v.id("revisions"), event: revision.events.anyone },
  handler: async (ctx, { revisionId, event }) => await revision.send(ctx, revisionId, event),
});

export const revisionSteps = query({
  args: { revisionId: v.id("revisions") },
  handler: async (ctx, { revisionId }) => await revision.inspect(ctx, revisionId),
});

function started(result: SendResult) {
  return result.status === "done" ? (result.created.find((item) => item.machine === "revision")?.id as Id<"revisions"> | undefined) : undefined;
}
