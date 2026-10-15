import { timerArgs } from "../../convex/lib/machine";
import { internalMutation } from "./_generated/server";
import { runFollowUps } from "./followUps";
import { timer } from "./machines";
// Every machine must be loaded here, or its timers find no machine and its
// links find no target (the registry is filled by import). Each machine
// module also registers its follow-ups.
import "./booking/booking";
import "./dispatch/delivery";
import "./kyc/kyc";
import "./kyc/parallel";
import "./lobby/match";
import "./lobby/player";
import "./publishing/post";
import "./publishing/revision";

// Every machine's timer deliveries. The library fires a timer in a
// sub-transaction of this same mutation (`fire: true`), so the follow-ups run
// there too: they commit with the timer's step, or roll back and are retried
// with it.
export const fire = internalMutation({
  args: timerArgs,
  handler: async (ctx, args) => {
    const result = await timer(ctx, args);
    if (args.fire) await runFollowUps(ctx, args.machine, args.id, result);
    return result;
  },
});
