import { defineMachine } from "../../../convex/lib/machine";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import schema from "../schema";
import { revision } from "./revision";

// Scenario 8, the parent. A post's state says which revision is live.
// Editing starts a new draft revision (`creates`), and a revision that's
// published tells the post, which makes it live and tells the one it
// replaces: the link's resolver reads it off the state the step left, so it's
// the old live revision. Archiving withdraws the revisions still on their
// way. All one transaction.
//
// A revision is born only by this machine's EDIT step (its start event,
// OPEN, comes from the post), so `noOpenRevision` can't be skipped: in v3 a
// `revision.create` from any endpoint could.

const archive = { to: "archived", effect: "archive", sends: [{ machine: "revision", event: "POST_ARCHIVED", onRefused: "ignore" }] } as const;

export const post = defineMachine(
  schema,
  {
    name: "post",
    history: false,
    table: "posts",
    // Nobody signs in to these scenarios' publishing: v3's events were public.
    callers: { anyone: "Anyone can." },
    events: {
      anyone: { CREATE: {}, EDIT: {}, UNPUBLISH: {}, REPUBLISH: {}, ARCHIVE: {} },
      // Read the sender by `from.id`; the row supplies the typed revision ID.
      revision: { REVISION_PUBLISHED: {} },
    },
    guards: { noOpenRevision: "A revision is already being written or reviewed." },
    states: {
      start: { on: { CREATE: { to: "draft" } } },
      draft: {
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive" },
          // The first revision, or another after one was discarded.
          EDIT: { guard: "noOpenRevision", effect: "startOver", creates: { machine: "revision", event: "OPEN" } },
          ARCHIVE: archive,
        },
      },
      published: {
        on: {
          REVISION_PUBLISHED: { effect: "goLive", sends: [{ machine: "revision", event: "SUPERSEDED", onRefused: "rollback" }] },
          // Stays published, with a draft revision on the side.
          EDIT: { guard: "noOpenRevision", effect: "openRevision", creates: { machine: "revision", event: "OPEN" } },
          UNPUBLISH: { to: "unpublished", effect: "unpublish" },
          ARCHIVE: archive,
        },
      },
      unpublished: {
        on: {
          REVISION_PUBLISHED: { to: "published", effect: "goLive", sends: [{ machine: "revision", event: "SUPERSEDED", onRefused: "rollback" }] },
          REPUBLISH: { to: "published", effect: "republish" },
          ARCHIVE: archive,
        },
      },
      archived: {},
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
        await create(revision, { postId: id, number: (await lastNumber(ctx.db, id)) + 1, title: live.title, body: live.body }, { type: "OPEN" });
        return state;
      },
      startOver: async (ctx, { id, row, state, create }) => {
        await create(revision, { postId: id, number: (await lastNumber(ctx.db, id)) + 1, title: row.title, body: "" }, { type: "OPEN" });
        return state;
      },
      unpublish: async (_ctx, { state }) => ({ kind: "unpublished", lastLive: state.live, unpublishedAt: Date.now() }),
      republish: async (_ctx, { state }) => ({ kind: "published", live: state.lastLive, publishedAt: Date.now() }),
      archive: async () => ({ kind: "archived", archivedAt: Date.now() }),
    },
    links: {
      // The revision it replaces, off the state the step left. v6 permits
      // rollback here even below a scheduled publication's isolated delivery.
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
