import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { machinesFor, type AppCtx } from "../../convex/lib/machine";
import schema from "./schema";

// The root's v3 library bound to this app's schema, once. History, receipts
// and timers' bookkeeping go to the machineStore component (the root's,
// re-exported in ./machineStore), and every machine's timers are delivered
// by one internal mutation (convex/timers.ts), named by path.
export const { defineMachine, publicCtx, serverCtx, timer } = machinesFor(schema, {
  store: components.machineStore,
  timers: "timers:fire",
});

/** The ctx of the app's mutations and of effects: its db can't write a machine's state. */
export type MutationCtx = AppCtx<DataModel>;
