import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { defineMachines, deliveryArgs, type Machines } from "@convex-dev/state-machines";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation } from "./_generated/server";
import { booking } from "./booking/booking";
import { delivery } from "./dispatch/delivery";
import { kyc } from "./kyc/kyc";
import { access, onboarding } from "./kyc/parallel";
import { match } from "./lobby/match";
import { player } from "./lobby/player";
import { post } from "./publishing/post";
import { revision } from "./publishing/revision";
import schema from "./schema";

// Every machine, in one list, as the root's convex/machines.ts. The write
// guard (functions.ts), the delivery mutation below and the diagrams take them
// from here, and it throws at load if a state field has no machine or two, or
// if a link or a create doesn't line up.
export const machines: Machines<typeof schema> = defineMachines(schema, [booking, match, player, post, revision, kyc, onboarding, access, delivery], {
  mutation, internalMutation, internalQuery, deliver: internal.machines.deliver, component: components.stateMachines,
});

// Timers and isolated ignore links share this branded internal mutation.
// A thrown timer step keeps its timer until an operator rearms it:
// failedTimers lists it.
export const deliver = machines.internalMutation({ args: deliveryArgs, handler: machines.deliver });

export const rearmTimer = machines.internalMutation({
  args: { machine: v.string(), id: v.string(), event: v.string() },
  handler: machines.rearmTimer,
});

export const failedTimers = machines.internalQuery({ args: { paginationOpts: paginationOptsValidator }, handler: machines.failedTimers });
export const pruneHistory = machines.internalMutation({ args: { before: v.number() }, handler: machines.pruneHistory });
