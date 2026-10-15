import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { defineMachine } from "../machines";
import { ticket } from "./ticket";

// Compile-time checks for scenario 4. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const ticketId: Id<"tickets">;

export async function writes() {
  // @ts-expect-error pausing the SLA by hand: the clock belongs to its machine
  await ctx.db.patch("tickets", ticketId, { resolution: { status: "paused", remainingMs: 60_000 } });
  // @ts-expect-error so does the lifecycle's rev
  await ctx.db.patch("tickets", ticketId, { lifecycleRev: 0 });
  // Not caught: priority is app data. Raising it doesn't move a running
  // clock's due time, which was worked out from it at START.
  await ctx.db.patch("tickets", ticketId, { priority: "urgent" });
}

export async function creating() {
  await ticket.create(ctx, { customerId: "cara", subject: "Can't log in", priority: "normal" });
  await ticket.create(ctx, {
    customerId: "cara",
    subject: "Can't log in",
    priority: "normal",
    // @ts-expect-error the lifecycle's create can't start a sibling clock running
    resolution: { status: "running", dueAt: 1, timer: { dueAt: 1, attempt: 0 } },
  });
}

// Only a member with `timer: machineTimer` can have `after`. A clock that
// breaches has to be in a timed state, which is why each SLA is a machine of
// its own rather than a field the lifecycle's states carry.
const probe = {
  id: "resolutionProbe",
  table: "tickets",
  field: "resolution",
  initial: "not_started",
  events: { START: {} },
  effects: { breach: { returns: "breached", description: "Breaches." } },
} as const;
defineMachine({
  ...probe,
  states: {
    not_started: {},
    running: { after: { ms: 1, to: "breached", effect: "breach" } },
    // @ts-expect-error "add `timer: machineTimer` to this state's member in the schema"
    paused: { after: { ms: 1, to: "breached", effect: "breach" } },
    met: {},
    breached: {},
  },
});
