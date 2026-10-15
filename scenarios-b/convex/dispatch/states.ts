import { v } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// One delivery, from the shop to the door. A driver is offered it for 30
// seconds at a time; whoever passes (or doesn't answer) goes on `passedOn`,
// so the next offer goes to someone else.
export const dispatchState = v.union(
  // Nobody has it. Also where a lapsed or declined offer comes back to,
  // because a timer can't choose between "the next driver" and "nobody's free"
  // (see delivery.ts).
  v.object({ status: v.literal("ready_for_pickup"), passedOn: v.array(v.id("drivers")) }),
  v.object({
    status: v.literal("offered"),
    driver: v.id("drivers"),
    passedOn: v.array(v.id("drivers")),
    timer: machineTimer,
  }),
  v.object({ status: v.literal("assigned"), driver: v.id("drivers") }),
  // On the way. `position` is here only to show what a ping as a step costs
  // (functions.ts): the design says a state's data goes in its member.
  v.object({
    status: v.literal("picked_up"),
    driver: v.id("drivers"),
    pickedUpAt: v.number(),
    position: v.object({ lat: v.number(), lng: v.number(), at: v.number() }),
  }),
  v.object({ status: v.literal("delivered"), driver: v.id("drivers"), deliveredAt: v.number() }),
  v.object({ status: v.literal("failed_delivery"), driver: v.id("drivers"), reason: v.string() }),
  v.object({ status: v.literal("returned"), returnedAt: v.number() }),
);
