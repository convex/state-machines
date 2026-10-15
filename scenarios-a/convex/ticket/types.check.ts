import type { Id } from "../_generated/dataModel";
import { defineMachine, type MutationCtx } from "../machines";
import { clocksFor, lifecycle } from "./ticket";

// Compile-time checks for scenario 4. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const ticketId: Id<"tickets">;
const ticket = { customerId: "cara", subject: "Can't log in", priority: "normal" } as const;

export async function writes() {
  // @ts-expect-error pausing the SLA by hand: the clock belongs to its machine
  await ctx.db.patch("tickets", ticketId, { resolutionState: { kind: "paused", remainingMs: 60_000 } });
  // Not caught: priority is app data. Raising it doesn't move a running
  // clock's due time, which was worked out from it when the ticket opened.
  await ctx.db.patch("tickets", ticketId, { priority: "urgent" });
}

export async function creating() {
  await lifecycle.create(ctx, { ...ticket, lifecycleState: { kind: "open" }, ...clocksFor("normal") });
  // @ts-expect-error a ticket can't be made without its clocks
  await lifecycle.create(ctx, { ...ticket, lifecycleState: { kind: "open" } });
  // @ts-expect-error the lifecycle starts open
  await lifecycle.create(ctx, { ...ticket, lifecycleState: { kind: "closed", closedAt: 1 }, ...clocksFor("normal") });
  // Not caught: a sibling's start state is only checked at runtime (NOT_A_START, ticket.test.ts).
  await lifecycle.create(ctx, {
    ...ticket,
    lifecycleState: { kind: "open" },
    firstResponseState: { kind: "met", respondedAt: 1 },
    resolutionState: { kind: "running", dueAt: 1 },
  });
}

// A state can have several timers, each due at a number in its data, which
// is what a clock is. Two clocks still need two machines, because each has
// states of its own that the lifecycle's don't follow.
const probe = {
  name: "resolutionProbe",
  table: "tickets",
  field: "resolutionState",
  initial: "running",
  events: { lifecycle: { PAUSE: {} } },
} as const;
const code = { effects: { pause: async () => ({ remainingMs: 1 }), breach: async () => ({ breachedAt: 1 }) } };
defineMachine(
  {
    ...probe,
    states: {
      running: {
        timers: { MISSED: { at: "dueAt" }, NUDGE: { after: 60_000 } },
        on: { PAUSE: { to: "paused", effect: "pause" }, MISSED: { to: "breached", effect: "breach" }, NUDGE: {} },
      },
      paused: {},
      breached: {},
      met: {},
    },
  },
  code,
);
defineMachine(
  {
    ...probe,
    states: {
      running: {
        // @ts-expect-error a timer's `at` must be a number field of the state's data
        timers: { MISSED: { at: "remainingMs" } },
        on: { PAUSE: { to: "paused", effect: "pause" }, MISSED: { to: "breached", effect: "breach" } },
      },
      paused: {},
      breached: {},
      met: {},
    },
  },
  code,
);
