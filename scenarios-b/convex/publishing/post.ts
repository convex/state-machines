import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { defineMachine } from "../machines";
import { revision } from "./revision";

// Scenario 8, the parent. A post's stage says which revision is live.
// Editing a published post starts a new draft revision (`starts`), and a
// revision that's published tells the post, which makes it live and tells
// the one it replaces (`sends` via `stage.live`, read off the row as it was
// before the step, so it's the old live revision). All one transaction.

const supersede = <Via extends "stage.live" | "stage.lastLive">(via: Via) =>
  ({ machine: "revision", event: "SUPERSEDED", to: via }) as const;

export const post = defineMachine({
  id: "post",
  name: "A post",
  description: "What readers see, and which revision it is.",
  table: "posts",
  field: "stage",
  rev: "stageRev",
  initial: "draft",

  events: { EDIT: {}, UNPUBLISH: {}, REPUBLISH: {}, ARCHIVE: {} },
  receives: { REVISION_PUBLISHED: { from: "revision" } },

  guards: {
    noOpenRevision: { description: "A revision is already being written or reviewed." },
  },

  effects: {
    goLive: { returns: "published", description: "The revision that was published is live." },
    openRevision: { returns: "published", description: "Starts a draft from the live revision." },
    startOver: { returns: "draft", description: "Starts a new first revision." },
    unpublish: { returns: "unpublished", description: "Remembers the live revision." },
    republish: { returns: "published", description: "Puts the last live revision back." },
    archive: { returns: "archived", description: "Notes when." },
  },

  groups: {
    open: {
      label: "Not archived",
      states: ["draft", "published", "unpublished"],
      on: { ARCHIVE: { to: "archived", effect: "archive", label: "Archive" } },
    },
  },

  states: {
    draft: {
      label: "Never published",
      on: {
        REVISION_PUBLISHED: { to: "published", effect: "goLive", label: "First publish" },
        // The first revision was discarded: without this, the post is stuck.
        EDIT: { guard: "noOpenRevision", effect: "startOver", starts: "revision", label: "Edit" },
      },
    },
    published: {
      label: "Published",
      on: {
        REVISION_PUBLISHED: {
          to: "published",
          effect: "goLive",
          sends: supersede("stage.live"),
          label: "A new revision",
        },
        // Stays published, with a draft revision on the side. The effect has
        // to return published's data again, unchanged.
        EDIT: { guard: "noOpenRevision", effect: "openRevision", starts: "revision", label: "Edit" },
        UNPUBLISH: { to: "unpublished", effect: "unpublish", label: "Unpublish" },
      },
    },
    unpublished: {
      label: "Unpublished",
      on: {
        REVISION_PUBLISHED: {
          to: "published",
          effect: "goLive",
          sends: supersede("stage.lastLive"),
          label: "A new revision",
        },
        REPUBLISH: { to: "published", effect: "republish", label: "Republish" },
      },
    },
    archived: { label: "Archived", final: true },
  },
}).implement({
  guards: {
    noOpenRevision: async (ctx, { row }) => (await openRevision(ctx, row._id)) === null,
  },
  effects: {
    // `sender` is the revision whose step sent REVISION_PUBLISHED. Its ID is
    // a plain string to the types, so it's cast.
    goLive: async (_ctx, { sender }) => ({
      live: sender!.id as Id<"revisions">,
      publishedAt: Date.now(),
    }),
    openRevision: async (ctx, { row, state }) => {
      const live = (await ctx.db.get("revisions", state.live))!;
      await revision.create(ctx, {
        postId: row._id,
        number: (await lastNumber(ctx, row._id)) + 1,
        title: live.title,
        body: live.body,
      });
      return { live: state.live, publishedAt: state.publishedAt };
    },
    startOver: async (ctx, { row }) => {
      const number = (await lastNumber(ctx, row._id)) + 1;
      await revision.create(ctx, { postId: row._id, number, title: row.title, body: "" });
    },
    unpublish: async (_ctx, { state }) => ({ lastLive: state.live, unpublishedAt: Date.now() }),
    republish: async (_ctx, { state }) => ({ live: state.lastLive, publishedAt: Date.now() }),
    archive: async () => ({ archivedAt: Date.now() }),
  },
  history: { keep: 100 },
});

async function lastNumber(ctx: QueryCtx, postId: Id<"posts">) {
  const last = await ctx.db
    .query("revisions")
    .withIndex("by_post", (q) => q.eq("postId", postId))
    .order("desc")
    .first();
  return last?.number ?? 0;
}

/** A revision of the post that's still on its way: draft, in review or scheduled. */
export async function openRevision(ctx: QueryCtx, postId: Id<"posts">) {
  for (const status of ["draft", "in_review", "scheduled"] as const) {
    const found = await ctx.db
      .query("revisions")
      .withIndex("by_post_status", (q) => q.eq("postId", postId).eq("state.status", status))
      .first();
    if (found) return found;
  }
  return null;
}
