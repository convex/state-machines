import { internalMutation } from "./_generated/server";
import { timerArgs } from "./lib/machine";
import { timer } from "./machines";
// Every machine with timers must be loaded here, so its deliveries find it.
import "./project";
import "./version";

// Every machine's timer deliveries and their retries (machinesFor's
// `timers: "timers:fire"`). A delivery fires only if its timer is still
// pending in the machineStore component with the same due time.
export const fire = internalMutation({ args: timerArgs, handler: timer });
