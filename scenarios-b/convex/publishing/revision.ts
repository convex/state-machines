import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import schema from "../schema";

// Scenario 8, the child. One revision of a post goes through review once:
// draft, in review, scheduled (days away) or published straight away, and
// superseded when a later one is published. Publishing tells the post (a
// link to `row.postId`), and the post tells the revision it replaces.
//
// The scheduled publish is the state's timer, due at `publishAt`: leaving
// `scheduled` cancels it, and rescheduling moves it.
//
// REVISION_PUBLISHED keeps the default `onRefused`: a published revision
// without a live post would be wrong. remove() doesn't cascade to children,
// so the timer checks the parent first and discards an orphan instead. With
// that local fallback disabled, its link rolls back forever, even on rearm
// (publishing.test.ts). Ignoring the link would hide the broken invariant.

const published = { to: "published", effect: "publish", sends: [{ machine: "post", event: "REVISION_PUBLISHED" }] } as const;
const withdraw = { POST_ARCHIVED: { to: "discarded", effect: "discard", label: "Post archived" } } as const;

export const revision = defineMachine(
  schema,
  {
    name: "revision",
    table: "revisions",
    callers: { anyone: "Anyone can." },
    events: {
      anyone: {
        SUBMIT: {},
        REQUEST_CHANGES: {},
        PUBLISH: {},
        // Also reschedules, from `scheduled`.
        SCHEDULE: { publishAt: v.number() },
        UNSCHEDULE: {},
        DISCARD: {},
      },
      post: { OPEN: {}, SUPERSEDED: {}, POST_ARCHIVED: {} },
    },
    guards: { inFuture: "The publish time has to be in the future.", postOpen: "The post was archived or removed." },
    states: {
      start: { on: { OPEN: { to: "draft", label: "Opened" } } },
      draft: {
        label: "Draft",
        on: {
          SUBMIT: { to: "in_review", effect: "submit", label: "Submit" },
          DISCARD: { to: "discarded", effect: "discard", label: "Discard" },
          ...withdraw,
        },
      },
      in_review: {
        label: "In review",
        on: {
          REQUEST_CHANGES: { to: "draft", label: "Request changes" },
          PUBLISH: { ...published, label: "Publish now" },
          SCHEDULE: { to: "scheduled", guard: "inFuture", effect: "schedule", label: "Schedule" },
          ...withdraw,
        },
      },
      scheduled: {
        label: "Scheduled",
        timers: { PUBLISH_DUE: { at: "publishAt" } },
        on: {
          // Stays scheduled, with the new time: the timer moves with it.
          SCHEDULE: { guard: "inFuture", effect: "schedule", label: "Reschedule" },
          UNSCHEDULE: { to: "in_review", effect: "submit", label: "Unschedule" },
          PUBLISH: { ...published, label: "Publish now" },
          PUBLISH_DUE: [
            { ...published, guard: "postOpen", label: "Time to publish" },
            { to: "discarded", effect: "discard", label: "Post gone" },
          ],
          ...withdraw,
        },
      },
      published: {
        label: "Published",
        on: { SUPERSEDED: { to: "superseded", effect: "supersede", label: "Replaced" } },
      },
      superseded: { label: "Superseded" },
      discarded: { label: "Discarded" },
    },
  },
  {
    callers: { anyone: () => true },
    guards: {
      inFuture: (_ctx, { event }) => event.publishAt > Date.now(),
      postOpen: async (ctx, { row }) => {
        const parent = await ctx.db.get("posts", row.postId);
        return parent !== null && parent.state.kind !== "archived";
      },
    },
    // Each returns the whole state it enters, or the one it stays in.
    effects: {
      submit: async () => ({ kind: "in_review", submittedAt: Date.now() }),
      schedule: async (_ctx, { event }) => ({ kind: "scheduled", publishAt: event.publishAt }),
      publish: async () => ({ kind: "published", publishedAt: Date.now() }),
      supersede: async (_ctx, { state }) => ({ kind: "superseded", publishedAt: state.publishedAt, supersededAt: Date.now() }),
      discard: async () => ({ kind: "discarded", discardedAt: Date.now() }),
    },
    links: {
      "post.REVISION_PUBLISHED": { to: ({ row }) => row.postId, payload: ({ id }) => ({ revision: id }) },
    },
  },
);
