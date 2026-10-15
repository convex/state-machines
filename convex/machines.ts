import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { machinesFor, type AppCtx } from "./lib/machine";
import schema from "./schema";

// The machine library bound to this app's schema, once. The schema's types
// give every machine its states and their data, and its validators give the
// same at runtime. History, receipts and timers' bookkeeping go to the
// machineStore component, and every machine's timers are delivered by one
// internal mutation (convex/timers.ts), named by path so no machine's type
// depends on `internal`.
export const { defineMachine, publicCtx, serverCtx, timer } = machinesFor(schema, {
  store: components.machineStore,
  timers: "timers:fire",
});

/** The ctx of the app's mutations and of effects: its db can't write a machine's state. */
export type MutationCtx = AppCtx<DataModel>;
