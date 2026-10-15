import { components } from "./_generated/api";
import { machinesFor } from "./lib/machine";
import schema from "./schema";

// The machine library bound to this app's schema, once, like v1's
// convex/native/charts.ts. The schema's types give every machine its state
// names and data, and its validators give the same at runtime. History and
// receipts go to the machineHistory component, and every machine's timers
// are delivered by one internal mutation (convex/timers.ts), named by path so
// no machine's type depends on `internal`.
export const { defineMachine, guardWrites, timer, manifests } = machinesFor(schema, {
  history: components.machineHistory,
  timers: "timers:fire",
});
