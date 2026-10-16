import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import { hasRole, signedInAs } from "../lib/auth";
import schema from "../schema";

// A support ticket: three machines on one row. The lifecycle
// (`lifecycleState`) is what agents and customers move. The two SLA clocks
// have states the lifecycle's don't follow, so each is its own machine
// (`firstResponseState`, `resolutionState`), and the lifecycle tells them
// what happened with declared links to the row's own ID. A clock that has
// finished refuses the news, and the lifecycle's step stands (`onRefused:
// "ignore"`, recorded in its history), so `met` and `breached` are plain
// final states.
//
// The customer's OPEN starts all three. Each clock's start works out its
// due time from the row's priority, and arms its timer.

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const FIRST_RESPONSE_MS = { urgent: HOUR, normal: 8 * HOUR } as const;
export const RESOLUTION_MS = { urgent: 4 * HOUR, normal: 3 * DAY } as const;
export const AUTO_CLOSE_MS = 7 * DAY;

// What the lifecycle tells the clocks. A finished clock refuses, and the step stands.
const responded = { machine: "firstResponse", event: "RESPONDED", onRefused: "ignore" } as const;
const pause = { machine: "resolution", event: "PAUSE", onRefused: "ignore" } as const;
const resume = { machine: "resolution", event: "RESUME", onRefused: "ignore" } as const;
const solved = { machine: "resolution", event: "SOLVED", onRefused: "ignore" } as const;
const reopened = { machine: "resolution", event: "REOPENED", onRefused: "ignore" } as const;
// What v3's `unsolved` group did, named in open, pending_customer and on_hold.
const solve = { to: "solved", effect: "solve", sends: [responded, solved], label: "Solve" } as const;
const addsReply = { label: "Customer adds a reply" } as const;
// Every link goes to the same row.
const sameTicket = { to: ({ id }: { id: Id<"tickets"> }) => id };

export const lifecycle = defineMachine(
  schema,
  {
    name: "lifecycle",
    table: "tickets",
    field: "lifecycleState",
    callers: {
      customer: "Only the ticket's customer can do that.",
      agent: "Only support agents can do that.",
    },
    events: {
      customer: { OPEN: {}, CUSTOMER_REPLY: {} },
      agent: { AGENT_REPLY: {}, ASK_CUSTOMER: {}, HOLD: { reason: v.string() }, RELEASE: {}, SOLVE: {} },
    },

    states: {
      start: { on: { OPEN: { to: "open", label: "Open" } } },
      open: {
        label: "Open",
        on: {
          // Stays open, and tells the first-response clock.
          AGENT_REPLY: { sends: [responded], label: "Agent replies" },
          ASK_CUSTOMER: { to: "pending_customer", effect: "ask", sends: [responded, pause], label: "Ask the customer" },
          HOLD: { to: "on_hold", effect: "hold", label: "Put on hold" },
          SOLVE: solve,
          CUSTOMER_REPLY: addsReply,
        },
      },
      pending_customer: {
        label: "Waiting on the customer",
        on: {
          CUSTOMER_REPLY: { to: "open", sends: [resume], label: "Customer replies" },
          SOLVE: solve,
        },
      },
      on_hold: {
        label: "On hold",
        on: { RELEASE: { to: "open", label: "Release" }, SOLVE: solve, CUSTOMER_REPLY: addsReply },
      },
      solved: {
        label: "Solved",
        timers: { AUTO_CLOSE: { after: AUTO_CLOSE_MS } },
        on: {
          AUTO_CLOSE: { to: "closed", effect: "close", label: "7 days" },
          CUSTOMER_REPLY: { to: "open", sends: [reopened], label: "Customer replies" },
        },
      },
      closed: { label: "Closed" },
    },
  },
  {
    callers: { customer: signedInAs("customerId"), agent: hasRole("agent") },
    effects: {
      ask: async () => ({ kind: "pending_customer", askedAt: Date.now() }),
      hold: async (_ctx, { event }) => ({ kind: "on_hold", reason: event.reason }),
      // Solving is a public reply too.
      solve: async () => ({ kind: "solved", solvedAt: Date.now() }),
      close: async () => ({ kind: "closed", closedAt: Date.now() }),
    },
    links: {
      "firstResponse.RESPONDED": sameTicket,
      "resolution.PAUSE": sameTicket,
      "resolution.RESUME": sameTicket,
      "resolution.SOLVED": sameTicket,
      "resolution.REOPENED": sameTicket,
    },
  },
);

// The first-response clock: due from the moment the ticket opens.
export const firstResponse = defineMachine(
  schema,
  {
    name: "firstResponse",
    table: "tickets",
    field: "firstResponseState",
    // Only to be born: a row's machines all take its first event.
    callers: { customer: "Only the ticket's customer can do that." },
    events: { customer: { OPEN: {} }, lifecycle: { RESPONDED: {} } },
    states: {
      start: { on: { OPEN: { to: "due", effect: "startClock", label: "Open" } } },
      due: {
        label: "Due",
        timers: { MISSED: { at: "dueAt" } },
        on: {
          RESPONDED: { to: "met", effect: "meet", label: "First reply" },
          MISSED: { to: "breached", effect: "breach", label: "Missed" },
        },
      },
      met: { label: "Met" },
      breached: { label: "Breached" },
    },
  },
  {
    callers: { customer: signedInAs("customerId") },
    effects: {
      startClock: async (_ctx, { row }) => ({ kind: "due", dueAt: Date.now() + FIRST_RESPONSE_MS[row.priority] }),
      meet: async () => ({ kind: "met", respondedAt: Date.now() }),
      breach: async () => ({ kind: "breached", breachedAt: Date.now() }),
    },
  },
);

// The resolution clock: it stops while the ticket waits on the customer and
// starts again with what was left. Solving stops it for good, unless the
// customer reopens the ticket.
export const resolution = defineMachine(
  schema,
  {
    name: "resolution",
    table: "tickets",
    field: "resolutionState",
    callers: { customer: "Only the ticket's customer can do that." },
    events: { customer: { OPEN: {} }, lifecycle: { PAUSE: {}, RESUME: {}, SOLVED: {}, REOPENED: {} } },
    states: {
      start: { on: { OPEN: { to: "running", effect: "startClock", label: "Open" } } },
      running: {
        label: "Running",
        timers: { MISSED: { at: "dueAt" } },
        on: {
          PAUSE: { to: "paused", effect: "pause", label: "Waiting on the customer" },
          SOLVED: { to: "met", effect: "meet", label: "Solved" },
          MISSED: { to: "breached", effect: "breach", label: "Missed" },
        },
      },
      paused: {
        label: "Paused",
        on: {
          RESUME: { to: "running", effect: "resume", label: "Customer replied" },
          SOLVED: { to: "met", effect: "meet", label: "Solved" },
        },
      },
      met: { label: "Met", on: { REOPENED: { to: "running", effect: "resume", label: "Reopened" } } },
      // Missed is missed: the lifecycle's later news is refused.
      breached: { label: "Breached" },
    },
  },
  {
    callers: { customer: signedInAs("customerId") },
    effects: {
      startClock: async (_ctx, { row }) => ({ kind: "running", dueAt: Date.now() + RESOLUTION_MS[row.priority] }),
      pause: async (_ctx, { state }) => ({ kind: "paused", remainingMs: Math.max(0, state.dueAt - Date.now()) }),
      resume: async (_ctx, { state }) => ({ kind: "running", dueAt: Date.now() + state.remainingMs }),
      meet: async (_ctx, { state }) => ({
        kind: "met",
        remainingMs: state.kind === "running" ? Math.max(0, state.dueAt - Date.now()) : state.remainingMs,
      }),
      breach: async () => ({ kind: "breached", breachedAt: Date.now() }),
    },
  },
);
