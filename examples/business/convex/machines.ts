import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { defineMachines, deliveryArgs, type Machines } from "@convex-dev/state-machines";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation } from "./_generated/server";
import { approval } from "./approval/approval";
import { review } from "./approval/review";
import { job } from "./job/job";
import { fulfillment } from "./order/fulfillment";
import { payment } from "./order/payment";
import schema from "./schema";
import { subscription } from "./subscription/subscription";
import { firstResponse, lifecycle, resolution } from "./ticket/ticket";

// The five scenarios' nine machines, in one list. The write guard
// (functions.ts), the delivery mutation below and the diagrams take them from
// here, and it throws at load if a state field in the schema has no machine,
// if machines on one row don't take the same start events, or if a link or
// a create doesn't line up.
export const machines: Machines<typeof schema> = defineMachines(
  schema,
  [payment, fulfillment, subscription, review, approval, lifecycle, firstResponse, resolution, job],
  { mutation, internalMutation, internalQuery, deliver: internal.machines.deliver, component: components.stateMachines },
);

// Timers and isolated ignore links share one branded delivery mutation.
// Timers get one delivery each: if its step throws, the job
// shows as failed (failedTimers lists it), and the timer stays pending until an
// operator rearms it.
export const deliver = machines.internalMutation({ args: deliveryArgs, handler: machines.deliver });

export const rearmTimer = machines.internalMutation({
  args: { machine: v.string(), id: v.string(), event: v.string() },
  handler: machines.rearmTimer,
});

// Operator recovery and bounded retention, separate from provider inboxes.
export const failedTimers = machines.internalQuery({ args: { paginationOpts: paginationOptsValidator }, handler: machines.failedTimers });
export const pruneHistory = machines.internalMutation({ args: { before: v.number() }, handler: machines.pruneHistory });
