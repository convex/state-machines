import { timerArgs } from "../../convex/lib/machine";
import { internalMutation } from "./_generated/server";
import { timer } from "./machines";
// Every machine must be loaded here, or its timers find no machine and its
// links find no target (the registry is filled by import).
import "./booking/booking";
import "./dispatch/delivery";
import "./kyc/kyc";
import "./kyc/parallel";
import "./lobby/match";
import "./lobby/player";
import "./publishing/post";
import "./publishing/revision";

// Every machine's timer deliveries and their retries (machinesFor's
// `timers: "timers:fire"`). Nothing else runs here: v2's follow-ups are gone.
export const fire = internalMutation({ args: timerArgs, handler: timer });
