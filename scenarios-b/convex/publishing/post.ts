import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { defineMachine } from "../machines";
import { revision } from "./revision";

// Scenario 8, the parent. A post's state says which revision is live.
// Editing starts a new draft revision (`creates`), and a revision that's
// published tells the post, which makes it live and tells the one it
// replaces: the effect reads it off the state as it was before the step, so
// it's the old live revision. Archiving withdraws the revisions still on
// their way, which v2's post couldn't reach. All one transaction.

export const post = defineMachine(
  {
    name: "post",
    table: "posts",
    initial: "draft",
    events: {
      public: { EDIT: {}, UNPUBLISH: {}, REPUBLISH: {}, ARCHIVE: {} },
      // The payload says which revision: typed, where v2 cast `sender.id`.
      revision: { REVISION_PUBLISHED: { revision: v.id("revisions") } },
    },
    guards: { noOpenRevision: "A revision is already being written or reviewed." },
    groups: {
      open: {
        label: "Not archived",
        states: ["draft", "published", "unpublished"],
        on: { ARCHIVE: { to: "archived", effect: "archive", sends: "revision.POST_ARCHIVED", label: "Archive" } },
      },
    },
    states: {
      draft: {
        label: "Never published",
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive", label: "First publish" },
          // The first revision was discarded: without this, the post is stuck.
          EDIT: { guard: "noOpenRevision", effect: "startOver", creates: "revision", label: "Edit" },
        },
      },
      published: {
        label: "Published",
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive", sends: "revision.SUPERSEDED", label: "A new revision" },
          // Stays published, with a draft revision on the side.
          EDIT: { guard: "noOpenRevision", effect: "openRevision", creates: "revision", label: "Edit" },
          UNPUBLISH: { to: "unpublished", effect: "unpublish", label: "Unpublish" },
        },
      },
      unpublished: {
        label: "Unpublished",
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive", sends: "revision.SUPERSEDED", label: "A new revision" },
          REPUBLISH: { to: "published", effect: "republish", label: "Republish" },
        },
      },
      archived: { label: "Archived" },
    },
  },
  {
    guards: {
      noOpenRevision: async (ctx, { id }) => (await openRevisions(ctx, id)).length === 0,
    },
    effects: {
      goLive: async (_ctx, { state, event, send }) => {
        const replaced = state.kind === "published" ? state.live : state.kind === "unpublished" ? state.lastLive : null;
        if (replaced) send(revision, replaced, { type: "SUPERSEDED" });
        return { live: event.revision, publishedAt: Date.now() };
      },
      openRevision: async (ctx, { id, state }) => {
        const live = (await ctx.db.get("revisions", state.live))!;
        await revision.create(ctx, {
          postId: id,
          number: (await lastNumber(ctx, id)) + 1,
          title: live.title,
          body: live.body,
          state: { kind: "draft" },
        });
      },
      startOver: async (ctx, { id, row }) => {
        const number = (await lastNumber(ctx, id)) + 1;
        await revision.create(ctx, { postId: id, number, title: row.title, body: "", state: { kind: "draft" } });
      },
      unpublish: async (_ctx, { state }) => ({ lastLive: state.live, unpublishedAt: Date.now() }),
      republish: async (_ctx, { state }) => ({ live: state.lastLive, publishedAt: Date.now() }),
      archive: async (ctx, { id, send }) => {
        send(revision, (await openRevisions(ctx, id)).map((item) => item._id), { type: "POST_ARCHIVED" });
        return { archivedAt: Date.now() };
      },
    },
    history: { keep: 100 },
  },
);

async function lastNumber(ctx: QueryCtx, postId: Id<"posts">) {
  const last = await ctx.db
    .query("revisions")
    .withIndex("by_post", (q) => q.eq("postId", postId))
    .order("desc")
    .first();
  return last?.number ?? 0;
}

/** The post's revisions still on their way: draft, in review or scheduled. */
export async function openRevisions(ctx: QueryCtx, postId: Id<"posts">) {
  const open: Doc<"revisions">[] = [];
  for (const kind of ["draft", "in_review", "scheduled"] as const)
    open.push(
      ...(await ctx.db
        .query("revisions")
        .withIndex("by_post_state", (q) => q.eq("postId", postId).eq("state.kind", kind))
        .take(10)),
    );
  return open;
}
