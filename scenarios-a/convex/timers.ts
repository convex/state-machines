import { internalMutation } from "./_generated/server";
import { timerArgs } from "../../convex/lib/machine";
import { align } from "./lib/dueAt";
import { timer } from "./machines";
// Every machine has to be loaded here, so a timer finds its machine and the
// machines its links tell. functions.ts imports them all.
import "./functions";

// Every machine's timer deliveries and their retries. A delivery's step runs
// in a sub-transaction (`fire: true`); a timer that step armed in a state with
// a due time in its data is moved there in the same sub-transaction.
export const fire = internalMutation({
  args: timerArgs,
  handler: async (ctx, args) => {
    const result = await timer(ctx, args);
    if (args.fire) await align(ctx, { machine: args.machine, id: args.id }, result);
    return result;
  },
});
