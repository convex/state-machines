import { defineMachine } from "@convex-dev/state-machines";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import schema from "../schema";
import { revision } from "./revision";

// Scenario 3, the parent. A post's state says which revision is live.
// Editing starts a new draft revision (`creates`), and a revision that's
// published tells the post, which makes it live and tells the one it
// replaces: the link's resolver reads it off the state the step left, so it's
// the old live revision. Archiving withdraws the revisions still on their
// way. All one transaction.
//
// A revision is born only by this machine's EDIT step (its start event,
// OPEN, comes from the post), so no endpoint can create one past
// `noOpenRevision`.

const archive = { to: "archived", effect: "archive", sends: [{ machine: "revision", event: "POST_ARCHIVED", onRefused: "ignore" }], description: "The post is archived for good, and any of its revisions still being written, reviewed or waiting to go live are withdrawn." } as const;

export const post = defineMachine(
  schema,
  {
    name: "post",
    history: false,
    table: "posts",
    description: "A post whose content is written as a series of revisions; it says which revision readers see.",
    // Nobody signs in to publish here: its events are public.
    callers: { anyone: "Anyone can." },
    events: {
      anyone: { CREATE: {}, EDIT: {}, UNPUBLISH: {}, REPUBLISH: {}, ARCHIVE: {} },
      // Read the sender by `from.id`; the row supplies the typed revision ID.
      revision: { REVISION_PUBLISHED: {} },
    },
    guards: { noOpenRevision: "A revision is already being written or reviewed." },
    states: {
      start: { on: { CREATE: { to: "draft", description: "An author creates a new post; readers see nothing until its first revision is published." } } },
      draft: {
        description: "The post has never been published; its first revision is still to be written and approved.",
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive", description: "The post's first revision is published, so the post goes live with it." },
          EDIT: { guard: "noOpenRevision", effect: "startOver", creates: { machine: "revision", event: "OPEN" }, description: "An author starts a revision from a blank body: the first one, or a fresh one after an earlier one was discarded; only one revision can be open at a time." },
          ARCHIVE: archive,
        },
      },
      published: {
        description: "The post is live, and readers see its live revision.",
        on: {
          REVISION_PUBLISHED: { effect: "goLive", sends: [{ machine: "revision", event: "SUPERSEDED", onRefused: "rollback" }], description: "A newer revision is published, so it goes live and the one it replaces is marked superseded." },
          EDIT: { guard: "noOpenRevision", effect: "openRevision", creates: { machine: "revision", event: "OPEN" }, description: "An author starts a new revision as a copy of the live one, while the post stays live; only one revision can be open at a time." },
          UNPUBLISH: { to: "unpublished", effect: "unpublish", description: "The post is taken down; its last live revision is remembered so it can be put back." },
          ARCHIVE: archive,
        },
      },
      unpublished: {
        description: "The post is taken down and readers can't see it; its last live revision is kept so it can go back up.",
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive", sends: [{ machine: "revision", event: "SUPERSEDED", onRefused: "rollback" }], description: "A newer revision is published while the post is down, so the post goes live again with it and the old one is marked superseded." },
          REPUBLISH: { to: "published", effect: "republish", description: "The post goes back up with the revision that was live before it came down." },
          ARCHIVE: archive,
        },
      },
      archived: { description: "The post is retired for good; nothing more can change it." },
    },
  },
  {
    callers: { anyone: () => true },
    guards: {
      noOpenRevision: async (ctx, { id }) => (await openRevisions(ctx.db, id)).length === 0,
    },
    // Each returns the whole state it enters, or the one it stays in.
    effects: {
      goLive: async (ctx, { from }) => {
        const revisionId = ctx.db.normalizeId("revisions", from.id);
        const sender = revisionId && (await ctx.db.get("revisions", revisionId));
        if (!sender) throw new Error("The publishing revision is gone.");
        return { kind: "published", live: sender._id, publishedAt: Date.now() };
      },
      openRevision: async (ctx, { id, state, create }) => {
        const live = (await ctx.db.get("revisions", state.live))!;
        await create(revision, { contentVersion: 0, postId: id, number: (await lastNumber(ctx.db, id)) + 1, title: live.title, body: live.body }, { type: "OPEN" });
        return state;
      },
      startOver: async (ctx, { id, row, state, create }) => {
        await create(revision, { contentVersion: 0, postId: id, number: (await lastNumber(ctx.db, id)) + 1, title: row.title, body: "" }, { type: "OPEN" });
        return state;
      },
      unpublish: async (_ctx, { state }) => ({ kind: "unpublished", lastLive: state.live, unpublishedAt: Date.now() }),
      republish: async (_ctx, { state }) => ({ kind: "published", live: state.lastLive, publishedAt: Date.now() }),
      archive: async () => ({ kind: "archived", archivedAt: Date.now() }),
    },
    links: {
      // The revision it replaces, off the state the step left. Rollback holds
      // here even below a scheduled publication's ignore link.
      "revision.SUPERSEDED": ({ state }) => (state.kind === "published" ? state.live : state.lastLive),
      // Every revision still on its way, found once the post is archived.
      "revision.POST_ARCHIVED": async ({ db, id }) => (await openRevisions(db, id)).map((item) => item._id),
    },
  },
);

async function lastNumber(db: DatabaseReader, postId: Id<"posts">) {
  const last = await db
    .query("revisions")
    .withIndex("by_post", (q) => q.eq("postId", postId))
    .order("desc")
    .first();
  return last?.number ?? 0;
}

/** The post's revisions still on their way: draft, in review or scheduled. */
export async function openRevisions(db: DatabaseReader, postId: Id<"posts">) {
  const open: Doc<"revisions">[] = [];
  for (const kind of ["draft", "in_review", "scheduled"] as const)
    open.push(
      ...(await db
        .query("revisions")
        .withIndex("by_post_state", (q) => q.eq("postId", postId).eq("state.kind", kind))
        .take(10)),
    );
  return open;
}
