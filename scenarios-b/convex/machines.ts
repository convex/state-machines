import { machinesFor, type AppCtx } from "../../convex/lib/machine";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import schema from "./schema";

// The root's machine library, bound to this app's schema, as the root's
// convex/machines.ts does. History, receipts and timers' bookkeeping go to
// this folder's copy of the machineStore component, and every machine's
// timers are delivered by convex/timers.ts.
export const { defineMachine, publicCtx, serverCtx, timer } = machinesFor(schema, {
  store: components.machineStore,
  timers: "timers:fire",
});

/** The ctx of the app's mutations and of effects: its db can't write a machine's state. */
export type MutationCtx = AppCtx<DataModel>;
