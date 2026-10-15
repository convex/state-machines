import { v } from "convex/values";

// A post, and its revisions as child rows. The post's stage says which
// revision is live; each revision goes through review once.
export const postStage = v.union(
  // Never published. Its first revision is being written.
  v.object({ status: v.literal("draft") }),
  v.object({ status: v.literal("published"), live: v.id("revisions"), publishedAt: v.number() }),
  // Taken down. REPUBLISH puts the last live revision back.
  v.object({ status: v.literal("unpublished"), lastLive: v.id("revisions"), unpublishedAt: v.number() }),
  v.object({ status: v.literal("archived"), archivedAt: v.number() }),
);

export const revisionState = v.union(
  v.object({ status: v.literal("draft") }),
  v.object({ status: v.literal("in_review"), submittedAt: v.number() }),
  // Publishes at `publishAt`, days away. Not a `machineTimer`: the library's
  // timers fire a fixed time after a state is entered, so this one is
  // scheduled by hand and its job kept here (see revision.ts).
  v.object({
    status: v.literal("scheduled"),
    publishAt: v.number(),
    job: v.id("_scheduled_functions"),
  }),
  // Live, or live until it was unpublished. The post's stage says which.
  v.object({ status: v.literal("published"), publishedAt: v.number() }),
  // A later revision replaced it.
  v.object({ status: v.literal("superseded"), publishedAt: v.number(), supersededAt: v.number() }),
  v.object({ status: v.literal("discarded"), discardedAt: v.number() }),
);
