import { v } from "convex/values";

// A booking for one place in a time slot. Holding a place, paying and turning
// up are one machine, and so is waiting for a place: a waitlisted booking
// becomes an ordinary one once it's offered a place and pays. The hold's and
// the offer's timers are the machine's (booking.ts), kept in the machineStore
// component, so neither state carries one.
export const bookingState = v.union(
  // Just created. REQUEST holds a place or joins the line, in the same
  // mutation: which start is right depends on the guards, and `create`
  // doesn't run any (see booking.ts).
  v.object({ kind: v.literal("requested") }),
  // A place is held for 10 minutes while the customer pays.
  v.object({ kind: v.literal("held") }),
  // The slot was full. The line is first in, first offered, by joinedAt.
  v.object({ kind: v.literal("waitlisted"), joinedAt: v.number() }),
  // A place came free, and it's this booking's for 15 minutes.
  v.object({ kind: v.literal("offered"), offeredAt: v.number() }),
  v.object({ kind: v.literal("confirmed"), paymentId: v.string(), paid: v.number() }),
  v.object({ kind: v.literal("checked_in"), paymentId: v.string(), checkedInAt: v.number() }),
  v.object({ kind: v.literal("completed"), paymentId: v.string(), completedAt: v.number() }),
  v.object({ kind: v.literal("no_show"), paymentId: v.string(), markedAt: v.number() }),
  // Cancelled from a hold, the line, an offer or a paid place. Only a paid
  // place has anything to refund, so `refunded` is 0 for the rest.
  v.object({ kind: v.literal("cancelled"), refunded: v.number(), cancelledAt: v.number() }),
  // The hold or the offer ran out.
  v.object({ kind: v.literal("expired"), lapsed: v.union(v.literal("hold"), v.literal("offer")) }),
);
