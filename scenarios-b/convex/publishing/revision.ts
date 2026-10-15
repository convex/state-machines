import { v } from "convex/values";
import { defineMachine } from "../machines";
import { post } from "./post";

// Scenario 8, the child. One revision of a post goes through review once:
// draft, in review, scheduled (days away) or published straight away, and
// superseded when a later one is published. Publishing tells the post
// (a link to `row.postId`), and the post tells the revision it replaces.
//
// The scheduled publish is the state's timer, due at `publishAt`: leaving
// `scheduled` cancels it, and rescheduling moves it. v2 built it by hand (a
// job in the state's data, a copied `cancelIfPending`, a guard to refuse a
// stale delivery, a caller event and its own mutation); all of that is gone.

export const revision = defineMachine(
  {
    name: "revision",
    table: "revisions",
    initial: "draft",
    events: {
      public: {
        SUBMIT: {},
        REQUEST_CHANGES: {},
        PUBLISH: {},
        // Also reschedules, from `scheduled`.
        SCHEDULE: { publishAt: v.number() },
        UNSCHEDULE: {},
        DISCARD: {},
      },
      post: { SUPERSEDED: {}, POST_ARCHIVED: {} },
    },
    guards: { inFuture: "The publish time has to be in the future." },
    groups: {
      open: {
        label: "On its way",
        states: ["draft", "in_review", "scheduled"],
        on: { POST_ARCHIVED: { to: "discarded", effect: "discard", label: "Post archived" } },
      },
    },
    states: {
      draft: {
        label: "Draft",
        on: {
          SUBMIT: { to: "in_review", effect: "submit", label: "Submit" },
          DISCARD: { to: "discarded", effect: "discard", label: "Discard" },
        },
      },
      in_review: {
        label: "In review",
        on: {
          REQUEST_CHANGES: { to: "draft", label: "Request changes" },
          PUBLISH: { to: "published", effect: "publish", sends: "post.REVISION_PUBLISHED", label: "Publish now" },
          SCHEDULE: { to: "scheduled", guard: "inFuture", effect: "schedule", label: "Schedule" },
        },
      },
      scheduled: {
        label: "Scheduled",
        timers: { PUBLISH_DUE: { at: "publishAt" } },
        on: {
          // Stays scheduled, with the new time: the timer moves with it.
          SCHEDULE: { guard: "inFuture", effect: "schedule", label: "Reschedule" },
          UNSCHEDULE: { to: "in_review", effect: "submit", label: "Unschedule" },
          PUBLISH: { to: "published", effect: "publish", sends: "post.REVISION_PUBLISHED", label: "Publish now" },
          PUBLISH_DUE: { to: "published", effect: "publish", sends: "post.REVISION_PUBLISHED", label: "Time to publish" },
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
    guards: { inFuture: (_ctx, { event }) => event.publishAt > Date.now() },
    effects: {
      submit: async () => ({ submittedAt: Date.now() }),
      schedule: async (_ctx, { event }) => ({ publishAt: event.publishAt }),
      publish: async (_ctx, { id, row, send }) => {
        send(post, row.postId, { type: "REVISION_PUBLISHED", revision: id });
        return { publishedAt: Date.now() };
      },
      supersede: async (_ctx, { state }) => ({ publishedAt: state.publishedAt, supersededAt: Date.now() }),
      discard: async () => ({ discardedAt: Date.now() }),
    },
    history: { keep: 100 },
  },
);
