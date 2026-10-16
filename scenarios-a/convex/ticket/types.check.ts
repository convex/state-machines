import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import schema from "../schema";
import { lifecycle } from "./ticket";

// Compile-time checks for scenario 4. Nothing runs this file. Each
// expected error must really be an error when this app typechecks.
declare const ctx: MutationCtx;
declare const ticketId: Id<"tickets">;
const ticket = { customerId: "cara", subject: "Can't log in", priority: "normal" } as const;

export async function writes() {
  // @ts-expect-error pausing the SLA by hand: the clock belongs to its machine
  await ctx.db.patch("tickets", ticketId, { resolutionState: { kind: "paused", remainingMs: 60_000 } });
  // Still allowed: raising priority doesn't move the clocks set at OPEN.
  await ctx.db.patch("tickets", ticketId, { priority: "urgent" });
}

export async function creating() {
  await lifecycle.create(ctx, ticket, { type: "OPEN" });
  await lifecycle.create(
    ctx,
    {
      ...ticket,
      // @ts-expect-error a caller can't supply any of the three machines' states
      resolutionState: { kind: "met", remainingMs: 1 },
    },
    { type: "OPEN" },
  );
}

// Several timers in a state still compile. Parallel clocks need separate
// machines because their states don't follow the lifecycle's.
const probe = {
  name: "resolutionProbe",
  table: "tickets",
  field: "resolutionState",
  events: { server: { OPEN: {}, PAUSE: {} } },
} as const;
const code = {
  effects: {
    start: async () => ({ kind: "running" as const, dueAt: 1 }),
    pause: async () => ({ kind: "paused" as const, remainingMs: 1 }),
    breach: async () => ({ kind: "breached" as const, breachedAt: 1 }),
  },
};
defineMachine(
  schema,
  {
    ...probe,
    states: {
      start: { on: { OPEN: { to: "running", effect: "start" } } },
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
  schema,
  {
    ...probe,
    states: {
      start: { on: { OPEN: { to: "running", effect: "start" } } },
      running: {
        // @ts-expect-error at must name a required number field of this state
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
