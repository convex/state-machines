import { v } from "convex/values";

// One delivery, from the shop to the door. A driver is offered it for 30
// seconds at a time; whoever passes (or doesn't answer) goes on `passedOn`,
// so the next offer goes to someone else. The offer's timer is the machine's
// (delivery.ts), in the library's machineTimers table.
//
// The driver's live position isn't here, or anywhere on the delivery's row:
// it changes every few seconds, so it has a table of its own
// (`driverLocations`, in schema.ts), as v2's write-up recommended.
export const deliveryState = v.union(
  // Nobody has it, and nobody's free who hasn't passed on it.
  v.object({ kind: v.literal("ready_for_pickup"), passedOn: v.array(v.id("drivers")) }),
  v.object({ kind: v.literal("offered"), expiresAt: v.number(), driver: v.id("drivers"), passedOn: v.array(v.id("drivers")) }),
  v.object({ kind: v.literal("assigned"), driver: v.id("drivers") }),
  v.object({ kind: v.literal("picked_up"), driver: v.id("drivers"), pickedUpAt: v.number() }),
  v.object({ kind: v.literal("delivered"), driver: v.id("drivers"), deliveredAt: v.number() }),
  v.object({ kind: v.literal("failed_delivery"), driver: v.id("drivers"), reason: v.string() }),
  v.object({ kind: v.literal("returned"), returnedAt: v.number() }),
);
