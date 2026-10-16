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
// Manual publication rolls back if its post refuses. Timer chains cannot
// roll back in v5, so scheduled publication ignores refusal and checks the
// parent first, discarding an orphan. Forced purge does not cascade. Without
// that local guard, an orphan could be called published (publishing.test.ts).

const published = { to: "published", effect: "publish", sends: [{ machine: "post", event: "REVISION_PUBLISHED", onRefused: "rollback" }] } as const;
const withdraw = { POST_ARCHIVED: { to: "discarded", effect: "discard" } } as const;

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
    labels: {
      OPEN: "Opened", SUBMIT: "Submit", REQUEST_CHANGES: "Request changes", PUBLISH: "Publish now", SCHEDULE: "Schedule", UNSCHEDULE: "Unschedule",
      DISCARD: "Discard", POST_ARCHIVED: "Post archived", PUBLISH_DUE: "Time to publish", SUPERSEDED: "Replaced",
    },
    states: {
      start: { on: { OPEN: { to: "draft" } } },
      draft: {
        label: "Draft",
        on: {
          SUBMIT: { to: "in_review", effect: "submit" },
          DISCARD: { to: "discarded", effect: "discard" },
          ...withdraw,
        },
      },
      in_review: {
        label: "In review",
        on: {
          REQUEST_CHANGES: { to: "draft" },
          PUBLISH: { ...published },
          SCHEDULE: { to: "scheduled", guard: "inFuture", effect: "schedule" },
          ...withdraw,
        },
      },
      scheduled: {
        label: "Scheduled",
        timers: { PUBLISH_DUE: { at: "publishAt" } },
        on: {
          // Stays scheduled, with the new time: the timer moves with it.
          SCHEDULE: { guard: "inFuture", effect: "schedule" },
          UNSCHEDULE: { to: "in_review", effect: "submit" },
          PUBLISH: { ...published },
          PUBLISH_DUE: [
            { ...published, guard: "postOpen", sends: [{ machine: "post", event: "REVISION_PUBLISHED", onRefused: "ignore" }] },
            { to: "discarded", effect: "discard" },
          ],
          ...withdraw,
        },
      },
      published: {
        label: "Published",
        on: { SUPERSEDED: { to: "superseded", effect: "supersede" } },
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
      "post.REVISION_PUBLISHED": { targets: ({ row }) => row.postId, payload: ({ id }) => ({ revision: id }) },
    },
  },
);
