import { v } from "convex/values";

// A post, and its revisions as child rows. The post's state says which
// revision is live; each revision goes through review once.
export const postState = v.union(
  // Never published. Its first revision is being written.
  v.object({ kind: v.literal("draft") }),
  v.object({ kind: v.literal("published"), live: v.id("revisions"), publishedAt: v.number() }),
  // Taken down. REPUBLISH puts the last live revision back.
  v.object({ kind: v.literal("unpublished"), lastLive: v.id("revisions"), unpublishedAt: v.number() }),
  v.object({ kind: v.literal("archived"), archivedAt: v.number() }),
);

export const revisionState = v.union(
  v.object({ kind: v.literal("draft") }),
  v.object({ kind: v.literal("in_review"), submittedAt: v.number() }),
  // Publishes at `publishAt`, days away: the state's timer is due at this
  // field, so changing it moves the timer (revision.ts). No job ID here.
  v.object({ kind: v.literal("scheduled"), publishAt: v.number() }),
  // Live, or live until it was unpublished. The post's state says which.
  v.object({ kind: v.literal("published"), publishedAt: v.number() }),
  // A later revision replaced it.
  v.object({ kind: v.literal("superseded"), publishedAt: v.number(), supersededAt: v.number() }),
  // Discarded by its author, or withdrawn when its post was archived.
  v.object({ kind: v.literal("discarded"), discardedAt: v.number() }),
);
