import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// A support ticket: three machines on one row. A state has one timer, and an
// open ticket has two SLA clocks running at once, so each clock is its own
// machine next to the ticket's lifecycle, and the lifecycle tells them what
// happened with declared links.

export const ticketLifecycle = v.union(
  v.object({ status: v.literal("open") }),
  v.object({ status: v.literal("pending_customer"), askedAt: v.number() }),
  v.object({ status: v.literal("on_hold"), reason: v.string() }),
  // Closes itself after 7 days unless the customer replies.
  v.object({ status: v.literal("solved"), solvedAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("closed"), closedAt: v.number() }),
);

// "First response due". `not_started` exists only because the lifecycle's
// create can't start another machine on the row in a state with a timer.
export const firstResponseSla = v.union(
  v.object({ status: v.literal("not_started") }),
  // Due an hour after an urgent ticket opens, 8 hours after a normal one.
  // The library arms a state's timer at one fixed `after.ms`, so the time is
  // in the data and lib/dueAt.ts moves the timer to it.
  v.object({ status: v.literal("due"), dueAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("met"), respondedAt: v.number() }),
  v.object({ status: v.literal("breached"), breachedAt: v.number() }),
);

// "Resolution due". It stops while the ticket waits on the customer (or is
// solved) and starts again with what was left.
export const resolutionSla = v.union(
  v.object({ status: v.literal("not_started") }),
  // `dueAt` is when it breaches. The timer is moved to it after each step
  // (lib/dueAt.ts), because the library arms timers at a fixed `after.ms`.
  v.object({ status: v.literal("running"), dueAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("paused"), remainingMs: v.number() }),
  v.object({ status: v.literal("breached"), breachedAt: v.number() }),
  v.object({ status: v.literal("met"), remainingMs: v.number() }),
);
