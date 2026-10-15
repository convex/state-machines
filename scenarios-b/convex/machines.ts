import { machinesFor } from "../../convex/lib/machine";
import { components } from "./_generated/api";
import schema from "./schema";

// The root's machine library, bound to this app's schema, as the root's
// convex/machines.ts does. Every machine's timers are delivered by
// convex/timers.ts, which also runs the follow-ups (followUps.ts).
export const { defineMachine, guardWrites, timer, manifests } = machinesFor(schema, {
  history: components.machineHistory,
  timers: "timers:fire",
});
