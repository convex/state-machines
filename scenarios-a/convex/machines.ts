import { components } from "./_generated/api";
import { machinesFor } from "../../convex/lib/machine";
import schema from "./schema";

// The library bound to this app's schema, once. History and request
// receipts go to the machineHistory component (the root's, re-exported in
// ./history), and every machine's timers to one internal mutation
// (convex/timers.ts), named by path.
export const { defineMachine, guardWrites, timer, manifests } = machinesFor(schema, {
  history: components.machineHistory,
  timers: "timers:fire",
});
