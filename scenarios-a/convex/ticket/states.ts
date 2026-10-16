import { v } from "convex/values";

// A support ticket: three machines on one row. The lifecycle is what agents
// and customers move; the two SLA clocks have states of their own (met,
// breached, paused) that don't follow the lifecycle's, so each is a machine
// next to it, and the lifecycle tells them what happened with declared
// links. A ticket is born by the customer's OPEN, which all three take: the
// clocks' starts work out their due times from the priority.

export const lifecycleState = v.union(
  v.object({ kind: v.literal("open") }),
  v.object({ kind: v.literal("pending_customer"), askedAt: v.number() }),
  v.object({ kind: v.literal("on_hold"), reason: v.string() }),
  // Closes itself after 7 days unless the customer replies.
  v.object({ kind: v.literal("solved"), solvedAt: v.number() }),
  v.object({ kind: v.literal("closed"), closedAt: v.number() }),
);

// "First response due": an hour after an urgent ticket opens, 8 hours after
// a normal one. Breached at `dueAt`, a timer at that field.
export const firstResponseState = v.union(
  v.object({ kind: v.literal("due"), dueAt: v.number() }),
  v.object({ kind: v.literal("met"), respondedAt: v.number() }),
  v.object({ kind: v.literal("breached"), breachedAt: v.number() }),
);

// "Resolution due". It stops while the ticket waits on the customer (or is
// solved) and starts again with what was left.
export const resolutionState = v.union(
  // Breached at `dueAt`, a timer at that field.
  v.object({ kind: v.literal("running"), dueAt: v.number() }),
  v.object({ kind: v.literal("paused"), remainingMs: v.number() }),
  v.object({ kind: v.literal("breached"), breachedAt: v.number() }),
  v.object({ kind: v.literal("met"), remainingMs: v.number() }),
);
