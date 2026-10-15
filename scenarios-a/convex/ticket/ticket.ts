import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { defineMachine } from "../machines";

// A support ticket: three machines on one row. The lifecycle
// (`lifecycleState`) is what agents and customers move. The two SLA clocks
// have states the lifecycle's don't follow, so each is its own machine
// (`firstResponseState`, `resolutionState`), and the lifecycle tells them
// what happened with typed links to the row's own ID. A clock that has
// finished refuses the news, and the lifecycle's step stands, so `met` and
// `breached` are plain final states.
//
// A ticket's create starts all three, the clocks already running from the
// priority (`clocksFor`), and arms their timers.

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const FIRST_RESPONSE_MS = { urgent: HOUR, normal: 8 * HOUR } as const;
export const RESOLUTION_MS = { urgent: 4 * HOUR, normal: 3 * DAY } as const;
export const AUTO_CLOSE_MS = 7 * DAY;

export const lifecycle = defineMachine(
  {
    name: "lifecycle",
    table: "tickets",
    field: "lifecycleState",
    initial: "open",
    events: {
      public: {
        // From agents.
        AGENT_REPLY: {},
        ASK_CUSTOMER: {},
        HOLD: { reason: v.string() },
        RELEASE: {},
        SOLVE: {},
        // From the customer.
        CUSTOMER_REPLY: {},
      },
    },

    groups: {
      unsolved: {
        label: "Unsolved",
        states: ["open", "pending_customer", "on_hold"],
        on: {
          SOLVE: { to: "solved", effect: "solve", sends: ["firstResponse.RESPONDED", "resolution.SOLVED"], label: "Solve" },
          // Stays. Waiting on the customer has its own, which wins.
          CUSTOMER_REPLY: { label: "Customer adds a reply" },
        },
      },
    },

    states: {
      open: {
        label: "Open",
        on: {
          // Stays open; its effect only sends the link.
          AGENT_REPLY: { effect: "reply", sends: "firstResponse.RESPONDED", label: "Agent replies" },
          ASK_CUSTOMER: {
            to: "pending_customer",
            effect: "ask",
            sends: ["firstResponse.RESPONDED", "resolution.PAUSE"],
            label: "Ask the customer",
          },
          HOLD: { to: "on_hold", effect: "hold", label: "Put on hold" },
        },
      },
      pending_customer: {
        label: "Waiting on the customer",
        on: { CUSTOMER_REPLY: { to: "open", effect: "answered", sends: "resolution.RESUME", label: "Customer replies" } },
      },
      on_hold: {
        label: "On hold",
        on: { RELEASE: { to: "open", label: "Release" } },
      },
      solved: {
        label: "Solved",
        timers: { AUTO_CLOSE: { after: AUTO_CLOSE_MS } },
        on: {
          AUTO_CLOSE: { to: "closed", effect: "close", label: "7 days" },
          CUSTOMER_REPLY: { to: "open", effect: "reopen", sends: "resolution.REOPENED", label: "Customer replies" },
        },
      },
      closed: { label: "Closed" },
    },
  },
  {
    effects: {
      reply: async (_ctx, { id, send }) => send(firstResponse, id, { type: "RESPONDED" }),
      ask: async (_ctx, { id, send }) => {
        send(firstResponse, id, { type: "RESPONDED" });
        send(resolution, id, { type: "PAUSE" });
        return { askedAt: Date.now() };
      },
      answered: async (_ctx, { id, send }) => send(resolution, id, { type: "RESUME" }),
      hold: async (_ctx, { event }) => ({ reason: event.reason }),
      // Solving is a public reply too.
      solve: async (_ctx, { id, send }) => {
        send(firstResponse, id, { type: "RESPONDED" });
        send(resolution, id, { type: "SOLVED" });
        return { solvedAt: Date.now() };
      },
      reopen: async (_ctx, { id, send }) => send(resolution, id, { type: "REOPENED" }),
      close: async () => ({ closedAt: Date.now() }),
    },
    history: { keep: 500 },
  },
);

// The first-response clock: due from the moment the ticket opens.
export const firstResponse = defineMachine(
  {
    name: "firstResponse",
    table: "tickets",
    field: "firstResponseState",
    initial: "due",
    events: { lifecycle: { RESPONDED: {} } },
    states: {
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
    effects: {
      meet: async () => ({ respondedAt: Date.now() }),
      breach: async () => ({ breachedAt: Date.now() }),
    },
  },
);

// The resolution clock: it stops while the ticket waits on the customer and
// starts again with what was left. Solving stops it for good, unless the
// customer reopens the ticket.
export const resolution = defineMachine(
  {
    name: "resolution",
    table: "tickets",
    field: "resolutionState",
    initial: "running",
    events: { lifecycle: { PAUSE: {}, RESUME: {}, SOLVED: {}, REOPENED: {} } },
    states: {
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
    effects: {
      pause: async (_ctx, { state }) => ({ remainingMs: Math.max(0, state.dueAt - Date.now()) }),
      resume: async (_ctx, { state }) => ({ dueAt: Date.now() + state.remainingMs }),
      meet: async (_ctx, { state }) => ({
        remainingMs: state.kind === "running" ? Math.max(0, state.dueAt - Date.now()) : state.remainingMs,
      }),
      breach: async () => ({ breachedAt: Date.now() }),
    },
  },
);

/** Both clocks, running from now: what a ticket's create starts them with. */
export function clocksFor(priority: Doc<"tickets">["priority"]) {
  const now = Date.now();
  return {
    firstResponseState: { kind: "due", dueAt: now + FIRST_RESPONSE_MS[priority] },
    resolutionState: { kind: "running", dueAt: now + RESOLUTION_MS[priority] },
  } as const;
}
