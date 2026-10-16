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
const solvable = { SOLVE: { to: "solved", effect: "solve", sends: [responded, solved] } } as const;
const addsReply = { CUSTOMER_REPLY: {} } as const;
// Every link goes to the same row.
const sameTicket = { targets: ({ id }: { id: Id<"tickets"> }) => id };

export const lifecycle = defineMachine(
  schema,
  {
    name: "lifecycle",
    labels: {
      OPEN: "Open",
      AGENT_REPLY: "Agent replies",
      CUSTOMER_REPLY: "Customer replies",
      ASK_CUSTOMER: "Ask the customer",
      HOLD: "Put on hold",
      RELEASE: "Release",
      SOLVE: "Solve",
      AUTO_CLOSE: "7 days",
    },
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
      start: { on: { OPEN: { to: "open" } } },
      open: {
        label: "Open",
        on: {
          // Stays open, and tells the first-response clock.
          AGENT_REPLY: { sends: [responded] },
          ASK_CUSTOMER: { to: "pending_customer", effect: "ask", sends: [responded, pause] },
          HOLD: { to: "on_hold", effect: "hold" },
          ...solvable,
          ...addsReply,
        },
      },
      pending_customer: {
        label: "Waiting on the customer",
        on: {
          CUSTOMER_REPLY: { to: "open", sends: [resume] },
          ...solvable,
        },
      },
      on_hold: {
        label: "On hold",
        on: { RELEASE: { to: "open" }, ...solvable, ...addsReply },
      },
      solved: {
        label: "Solved",
        timers: { AUTO_CLOSE: { after: AUTO_CLOSE_MS } },
        on: {
          AUTO_CLOSE: { to: "closed", effect: "close" },
          CUSTOMER_REPLY: { to: "open", sends: [reopened] },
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
    labels: { OPEN: "Open", RESPONDED: "Responded", MISSED: "Missed" },
    table: "tickets",
    field: "firstResponseState",
    // Only to be born: a row's machines all take its first event.
    callers: { customer: "Only the ticket's customer can do that." },
    events: { customer: { OPEN: {} }, lifecycle: { RESPONDED: {} } },
    states: {
      start: { on: { OPEN: { to: "due", effect: "startClock" } } },
      due: {
        label: "Due",
        timers: { MISSED: { at: "dueAt" } },
        on: {
          RESPONDED: { to: "met", effect: "meet" },
          MISSED: { to: "breached", effect: "breach" },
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
    labels: { OPEN: "Open", PAUSE: "Waiting on the customer", SOLVED: "Solved", MISSED: "Missed", RESUME: "Customer replied", REOPENED: "Reopened" },
    table: "tickets",
    field: "resolutionState",
    callers: { customer: "Only the ticket's customer can do that." },
    events: { customer: { OPEN: {} }, lifecycle: { PAUSE: {}, RESUME: {}, SOLVED: {}, REOPENED: {} } },
    states: {
      start: { on: { OPEN: { to: "running", effect: "startClock" } } },
      running: {
        label: "Running",
        timers: { MISSED: { at: "dueAt" } },
        on: {
          PAUSE: { to: "paused", effect: "pause" },
          SOLVED: { to: "met", effect: "meet" },
          MISSED: { to: "breached", effect: "breach" },
        },
      },
      paused: {
        label: "Paused",
        on: {
          RESUME: { to: "running", effect: "resume" },
          SOLVED: { to: "met", effect: "meet" },
        },
      },
      met: { label: "Met", on: { REOPENED: { to: "running", effect: "resume" } } },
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
