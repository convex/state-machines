import { internalMutation } from "./_generated/server";
import { timerArgs } from "./lib/machine";
import { timer } from "./machines";
// Every machine with links must be loaded here, so a version that times out
// can tell its project.
import "./project";
import "./version";

// Every machine's timer deliveries and their retries (machinesFor's
// `timers: "timers:fire"`). A delivery fires only if its row still holds the
// timer it was scheduled for.
export const fire = internalMutation({ args: timerArgs, handler: timer });
