import { v } from "convex/values";
import { dueAt } from "../lib/dueAt";
import { defineMachine } from "../machines";

// A support ticket: three machines on one row. The lifecycle (`lifecycle`) is
// what agents and customers move. A state has one timer, and an open ticket
// has two SLA clocks running at once, so each clock is its own machine
// (`firstResponse`, `resolution`), and the lifecycle tells them what happened
// with declared links to the row's own ID.
//
// A link the target refuses rolls the whole step back (LINK_REJECTED), so
// the clocks accept every event the lifecycle can send them in every state
// they can be in by then: a met or breached clock absorbs it and stays put.
// That's why `met` and `breached` aren't final.

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const FIRST_RESPONSE_MS = { urgent: HOUR, normal: 8 * HOUR } as const;
export const RESOLUTION_MS = { urgent: 4 * HOUR, normal: 3 * DAY } as const;
export const AUTO_CLOSE_MS = 7 * DAY;

const responded = { machine: "firstResponse", event: "RESPONDED", to: "_id" } as const;
const toResolution = (event: "PAUSE" | "RESUME" | "SOLVED" | "REOPENED") =>
  ({ machine: "resolution", event, to: "_id" }) as const;

export const ticket = defineMachine({
  id: "ticket",
  name: "Support ticket",
  description: "Open until solved; closes itself 7 days after, unless the customer replies.",
  table: "tickets",
  field: "lifecycle",
  rev: "lifecycleRev",
  initial: "open",

  events: {
    // From agents.
    AGENT_REPLY: {},
    ASK_CUSTOMER: {},
    HOLD: { reason: v.string() },
    RELEASE: {},
    SOLVE: {},
    // From the customer.
    CUSTOMER_REPLY: {},
  },

  effects: {
    ask: { returns: "pending_customer", description: "Waits on the customer. The resolution clock stops." },
    hold: { returns: "on_hold", description: "Keeps the reason. The clocks keep running." },
    solve: { returns: "solved", description: "Notes when. Closes in 7 days." },
    close: { returns: "closed", description: "Notes when." },
  },

  groups: {
    unsolved: {
      label: "Unsolved",
      states: ["open", "pending_customer", "on_hold"],
      on: {
        SOLVE: {
          to: "solved",
          effect: "solve",
          sends: [responded, toResolution("SOLVED")],
          label: "Solve",
          note: "a public reply",
        },
      },
    },
  },

  states: {
    open: {
      label: "Open",
      on: {
        AGENT_REPLY: { sends: responded, label: "Agent replies" },
        ASK_CUSTOMER: {
          to: "pending_customer",
          effect: "ask",
          sends: [responded, toResolution("PAUSE")],
          label: "Ask the customer",
        },
        HOLD: { to: "on_hold", effect: "hold", label: "Put on hold" },
        CUSTOMER_REPLY: { label: "Customer adds a reply" },
      },
    },
    pending_customer: {
      label: "Waiting on the customer",
      on: { CUSTOMER_REPLY: { to: "open", sends: toResolution("RESUME"), label: "Customer replies" } },
    },
    on_hold: {
      label: "On hold",
      on: {
        RELEASE: { to: "open", label: "Release" },
        CUSTOMER_REPLY: { label: "Customer adds a reply" },
      },
    },
    solved: {
      label: "Solved",
      after: { ms: AUTO_CLOSE_MS, to: "closed", effect: "close", label: "7 days" },
      on: { CUSTOMER_REPLY: { to: "open", sends: toResolution("REOPENED"), label: "Customer replies", note: "reopens" } },
    },
    closed: { label: "Closed", final: true },
  },
}).implement({
  effects: {
    ask: async () => ({ askedAt: Date.now() }),
    hold: async (_ctx, { event }) => ({ reason: event.reason }),
    solve: async () => ({ solvedAt: Date.now() }),
    close: async () => ({ closedAt: Date.now() }),
  },
  history: { keep: 500 },
});

// The first-response clock. START comes from the endpoint that opened the
// ticket: create() can't start a sibling machine in a timed state.
export const firstResponse = defineMachine({
  id: "firstResponse",
  name: "First response SLA",
  table: "tickets",
  field: "firstResponse",
  initial: "not_started",
  events: { START: {} },
  receives: { RESPONDED: { from: "ticket" } },
  effects: {
    start: { returns: "due", description: "Due in 1 hour (urgent) or 8 (normal)." },
    meet: { returns: "met", description: "Notes when the first reply went out." },
    breach: { returns: "breached", description: "Notes when it was missed." },
  },
  states: {
    not_started: { label: "Not started", on: { START: { to: "due", effect: "start", label: "Ticket opened" } } },
    due: {
      label: "Due",
      // Really due at `dueAt` (lib/dueAt.ts).
      after: { ms: FIRST_RESPONSE_MS.normal, to: "breached", effect: "breach", label: "Missed" },
      on: { RESPONDED: { to: "met", effect: "meet", label: "First reply" } },
    },
    met: { label: "Met", on: { RESPONDED: { label: "Later replies" } } },
    breached: { label: "Breached", on: { RESPONDED: { label: "Later replies" } } },
  },
}).implement({
  effects: {
    start: async (_ctx, { row }) => ({ dueAt: Date.now() + FIRST_RESPONSE_MS[row.priority] }),
    meet: async () => ({ respondedAt: Date.now() }),
    breach: async () => ({ breachedAt: Date.now() }),
  },
});

// The resolution clock: it stops while the ticket waits on the customer and
// starts again with what was left. Solving stops it for good, unless the
// customer reopens the ticket.
export const resolution = defineMachine({
  id: "resolution",
  name: "Resolution SLA",
  table: "tickets",
  field: "resolution",
  initial: "not_started",
  events: { START: {} },
  receives: {
    PAUSE: { from: "ticket" },
    RESUME: { from: "ticket" },
    SOLVED: { from: "ticket" },
    REOPENED: { from: "ticket" },
  },
  effects: {
    start: { returns: "running", description: "Due in 4 hours (urgent) or 3 days (normal)." },
    pause: { returns: "paused", description: "Keeps the time left." },
    resume: { returns: "running", description: "Due again, in the time that was left." },
    meet: { returns: "met", description: "Keeps the time left, in case it's reopened." },
    breach: { returns: "breached", description: "Notes when it was missed." },
  },
  states: {
    not_started: { label: "Not started", on: { START: { to: "running", effect: "start", label: "Ticket opened" } } },
    running: {
      label: "Running",
      // Really due at `dueAt` (lib/dueAt.ts).
      after: { ms: RESOLUTION_MS.normal, to: "breached", effect: "breach", label: "Missed" },
      on: {
        PAUSE: { to: "paused", effect: "pause", label: "Waiting on the customer" },
        SOLVED: { to: "met", effect: "meet", label: "Solved" },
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
    // Missed is missed: it absorbs the rest and stays.
    breached: {
      label: "Breached",
      on: { PAUSE: {}, RESUME: {}, SOLVED: {}, REOPENED: {} },
    },
  },
}).implement({
  effects: {
    start: async (_ctx, { row }) => ({ dueAt: Date.now() + RESOLUTION_MS[row.priority] }),
    pause: async (_ctx, { state }) => ({ remainingMs: Math.max(0, state.dueAt - Date.now()) }),
    resume: async (_ctx, { state }) => ({ dueAt: Date.now() + state.remainingMs }),
    meet: async (_ctx, { state }) => ({
      remainingMs: state.status === "running" ? Math.max(0, state.dueAt - Date.now()) : state.remainingMs,
    }),
    breach: async () => ({ breachedAt: Date.now() }),
  },
});

dueAt(firstResponse, { due: "dueAt" });
dueAt(resolution, { running: "dueAt" });
