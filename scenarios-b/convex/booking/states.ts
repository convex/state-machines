import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// A booking for one place in a time slot. Holding a place, paying and turning
// up are one machine, and so is waiting for a place: a waitlisted booking
// becomes an ordinary one once it's offered a place and pays.
export const bookingState = v.union(
  // Just created. REQUEST decides between a hold and the waitlist in the same
  // mutation: `create` only inserts in the one initial state, so the choice
  // needs a state of its own.
  v.object({ status: v.literal("requested") }),
  // A place is held for 10 minutes while the customer pays.
  v.object({ status: v.literal("held"), timer: machineTimer }),
  // The slot was full. The line is first in, first offered, by joinedAt.
  v.object({ status: v.literal("waitlisted"), joinedAt: v.number() }),
  // A place came free, and it's this booking's for 15 minutes.
  v.object({ status: v.literal("offered"), offeredAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("confirmed"), paymentId: v.string(), paid: v.number() }),
  v.object({ status: v.literal("checked_in"), paymentId: v.string(), checkedInAt: v.number() }),
  v.object({ status: v.literal("completed"), paymentId: v.string(), completedAt: v.number() }),
  v.object({ status: v.literal("no_show"), paymentId: v.string(), markedAt: v.number() }),
  // Cancelled from a hold, the line, an offer or a paid place. Only a paid
  // place has anything to refund, so `refunded` is 0 for the rest.
  v.object({ status: v.literal("cancelled"), refunded: v.number(), cancelledAt: v.number() }),
  // The hold or the offer ran out.
  v.object({ status: v.literal("expired"), lapsed: v.union(v.literal("hold"), v.literal("offer")) }),
);
