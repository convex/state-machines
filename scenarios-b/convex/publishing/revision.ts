import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { defineMachine } from "../machines";

// Scenario 8, the child. One revision of a post goes through review once:
// draft, in review, scheduled (days away) or published straight away, and
// superseded when a later one is published. Publishing tells the post
// (`sends` via `postId`), and the post tells the revision it replaces.
//
// The scheduled publish is a timer at a time from the event's payload, and
// the library's timers fire `after.ms` from entering a state, so it's
// scheduled by hand: the effect that schedules keeps the job in the state's
// data, and every way out of `scheduled` cancels it, since there are no exit
// effects. PUBLISH_DUE carries the time it was scheduled for, and `isDue`
// refuses a delivery for a time that was since changed, as the library's
// timers do with dueAt.

/** The internal mutation a scheduled publish runs, by path (no `internal` in a machine's types). */
const publishDue = makeFunctionReference<"mutation", { revisionId: Id<"revisions">; publishAt: number }>(
  "publishing/functions:publishDue",
);
const toPost = { machine: "post", event: "REVISION_PUBLISHED", to: "postId" } as const;

export const revision = defineMachine({
  id: "revision",
  name: "A revision",
  description: "One version of a post's content, through review once.",
  table: "revisions",
  field: "state",
  rev: "stateRev",
  initial: "draft",

  events: {
    SUBMIT: {},
    REQUEST_CHANGES: {},
    PUBLISH: {},
    // Also reschedules, from `scheduled`.
    SCHEDULE: { publishAt: v.number() },
    UNSCHEDULE: {},
    // Sent by the scheduled job. A caller event, so `isDue` checks the time.
    PUBLISH_DUE: { publishAt: v.number() },
    DISCARD: {},
  },
  receives: { SUPERSEDED: { from: "post" } },

  guards: {
    postOpen: { description: "The post is archived." },
    inFuture: { description: "The publish time has to be in the future.", needsPayload: true },
    isDue: { description: "This isn't the time it's scheduled for, or it isn't time yet.", needsPayload: true },
  },

  effects: {
    submit: { returns: "in_review", description: "Notes when." },
    schedule: { returns: "scheduled", description: "Schedules the publish, cancelling an earlier one." },
    unschedule: { returns: "in_review", description: "Cancels the scheduled publish." },
    publish: { returns: "published", description: "Notes when, and cancels a scheduled publish." },
    supersede: { returns: "superseded", description: "Notes when." },
    discard: { returns: "discarded", description: "Notes when." },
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
        PUBLISH: { to: "published", guard: "postOpen", effect: "publish", sends: toPost, label: "Publish now" },
        SCHEDULE: {
          to: "scheduled",
          guard: ["postOpen", "inFuture"],
          effect: "schedule",
          label: "Schedule",
        },
      },
    },
    scheduled: {
      label: "Scheduled",
      on: {
        // Back into `scheduled`, with the new time and a new job.
        SCHEDULE: { to: "scheduled", guard: "inFuture", effect: "schedule", label: "Reschedule" },
        UNSCHEDULE: { to: "in_review", effect: "unschedule", label: "Unschedule" },
        PUBLISH: { to: "published", guard: "postOpen", effect: "publish", sends: toPost, label: "Publish now" },
        PUBLISH_DUE: {
          to: "published",
          guard: ["isDue", "postOpen"],
          effect: "publish",
          sends: toPost,
          label: "Time to publish",
        },
      },
    },
    published: {
      label: "Published",
      on: { SUPERSEDED: { to: "superseded", effect: "supersede", label: "Replaced" } },
    },
    superseded: { label: "Superseded", final: true },
    discarded: { label: "Discarded", final: true },
  },
}).implement({
  guards: {
    // The post would refuse REVISION_PUBLISHED once archived, and a link the
    // target refuses throws (LINK_REJECTED) instead of being a rejection with
    // a reason. So the child checks the parent's rule itself, and inspect agrees.
    postOpen: async (ctx, { row }) => (await ctx.db.get("posts", row.postId))!.stage.status !== "archived",
    inFuture: (_ctx, { event }) => event.publishAt > Date.now(),
    isDue: (_ctx, { state, event }) => state.publishAt === event.publishAt && Date.now() >= event.publishAt,
  },
  effects: {
    submit: async () => ({ submittedAt: Date.now() }),
    schedule: async (ctx, { id, state, event }) => {
      if (state.status === "scheduled") await cancelIfPending(ctx, state.job);
      const job = await ctx.scheduler.runAt(event.publishAt, publishDue, {
        revisionId: id,
        publishAt: event.publishAt,
      });
      return { publishAt: event.publishAt, job };
    },
    unschedule: async (ctx, { state }) => {
      await cancelIfPending(ctx, state.job);
      return { submittedAt: Date.now() };
    },
    publish: async (ctx, { state }) => {
      if (state.status === "scheduled") await cancelIfPending(ctx, state.job);
      return { publishedAt: Date.now() };
    },
    supersede: async (_ctx, { state }) => ({ publishedAt: state.publishedAt, supersededAt: Date.now() }),
    discard: async () => ({ discardedAt: Date.now() }),
  },
  history: { keep: 100 },
});

// The library has this, but doesn't export it. Cancelling a job that already
// ran throws, so check first.
async function cancelIfPending(ctx: MutationCtx, job: Id<"_scheduled_functions">) {
  const scheduled = await ctx.db.system.get("_scheduled_functions", job);
  if (scheduled?.state.kind === "pending") await ctx.scheduler.cancel(job);
}
