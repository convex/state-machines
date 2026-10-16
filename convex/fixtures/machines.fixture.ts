import { internalMutationGeneric, makeFunctionReference } from "convex/server";
import { v, type ObjectType } from "convex/values";
import { defineMachine, defineMachines, timerArgs } from "../lib/machine";
import schema from "./schema.fixture";

// Machines on the fixture tables, for the library's tests. Two dots in the
// name, so none of this deploys.

// Two independent machines on one row, born by the same event.
export const power = defineMachine(
  schema,
  {
    name: "power",
    table: "lamps",
    field: "powerState",
    callers: { anyone: "Anyone can." },
    events: { anyone: { INSTALL: {}, TURN_ON: {}, TURN_OFF: {} } },
    states: {
      start: { on: { INSTALL: { to: "off" } } },
      off: { on: { TURN_ON: { to: "on", effect: "switchOn" } } },
      on: { on: { TURN_OFF: { to: "off" } } },
    },
  },
  { callers: { anyone: () => true }, effects: { switchOn: async () => ({ kind: "on", since: Date.now() }) } },
);
export const color = defineMachine(
  schema,
  {
    name: "color",
    table: "lamps",
    field: "colorState",
    callers: { anyone: "Anyone can." },
    events: { anyone: { INSTALL: {}, PAINT: { hue: v.number() }, RESET: {} } },
    states: {
      start: { on: { INSTALL: { to: "white" } } },
      white: { on: { PAINT: { to: "colored", effect: "paint" } } },
      colored: { on: { PAINT: { effect: "paint" }, RESET: { to: "white" } } },
    },
  },
  { callers: { anyone: () => true }, effects: { paint: async (_ctx, { event }) => ({ kind: "colored", hue: event.hue }) } },
);

export const HEARTBEAT_MS = 10_000;
export const MAX_RUN_MS = 60_000;

// One transition shared by two states, as a plain constant spread into each.
// `as const` keeps its literal types; the diagram draws it from each state.
const cancellable = { CANCEL: { to: "failed", effect: "cancel" } } as const;

export const job = defineMachine(
  schema,
  {
    name: "job",
    table: "jobs",
    callers: { owner: "Only the job's owner can do that." },
    events: {
      owner: { SUBMIT: { retryAt: v.optional(v.number()) }, CANCEL: {} },
      // The worker's reports, from an internal mutation.
      server: { START: {}, HEARTBEAT: { note: v.string() }, FINISH: {} },
    },
    guards: { later: "It has no retry time.", retriesLeft: "It has had 3 attempts." },
    states: {
      // Born waiting, if it has a retry time, or else queued: a guarded start.
      start: { on: { SUBMIT: [{ to: "waiting", guard: "later", effect: "wait" }, { to: "queued" }] } },
      queued: { on: { START: { to: "running", effect: "start" }, ...cancellable } },
      running: {
        // Due at the time in the data, which a heartbeat moves; and a fixed one.
        timers: { STALLED: { at: "deadline" }, TOO_LONG: { after: MAX_RUN_MS } },
        on: {
          HEARTBEAT: { effect: "beat" },
          FINISH: { to: "done", effect: "finish" },
          // A timer that chooses, like any event.
          STALLED: [
            { to: "waiting", guard: "retriesLeft", effect: "backOff" },
            { to: "failed", effect: "giveUp" },
          ],
          TOO_LONG: { to: "failed", effect: "giveUp" },
        },
      },
      waiting: { timers: { RETRY: { at: "retryAt" } }, on: { RETRY: { to: "running", effect: "start" }, ...cancellable } },
      done: {},
      failed: {},
    },
  },
  {
    callers: { owner: async (ctx, { row }) => (await ctx.auth.getUserIdentity())?.subject === row.owner },
    guards: {
      later: (_ctx, { event }) => event.retryAt !== undefined,
      retriesLeft: (_ctx, { state }) => state.attempt < 3,
    },
    effects: {
      wait: async (_ctx, { event }) => ({ kind: "waiting", attempt: 0, retryAt: event.retryAt! }),
      start: async (_ctx, { state }) => ({
        kind: "running",
        attempt: (state.kind === "waiting" ? state.attempt : 0) + 1,
        deadline: Date.now() + HEARTBEAT_MS,
        note: "",
      }),
      beat: async (_ctx, { state, event }) => ({ ...state, deadline: Date.now() + HEARTBEAT_MS, note: event.note }),
      finish: async (_ctx, { state }) => ({ kind: "done", attempt: state.attempt }),
      // 4, 16 seconds: the due time is the state's own data.
      backOff: async (_ctx, { state }) => ({ kind: "waiting", attempt: state.attempt, retryAt: Date.now() + 1_000 * 4 ** state.attempt }),
      giveUp: async (_ctx, { state, event }) => ({ kind: "failed", attempt: state.attempt, reason: event.type }),
      // From queued or waiting: the fragment's two states.
      cancel: async (_ctx, { state }) => ({ kind: "failed", attempt: state.kind === "waiting" ? state.attempt : 0, reason: "cancelled" }),
    },
  },
);

export const TICK_MS = 1_000;

// A timer whose step stays put is periodic: TICK is armed again from now
// each time. Its guard refuses once it's ticked enough, and the timer is
// spent. RESTART re-enters `watching`, which restarts TICK. No history, so
// only the refusal is recorded.
export const poll = defineMachine(
  schema,
  {
    name: "poll",
    table: "polls",
    history: false,
    callers: { anyone: "Anyone can." },
    events: { anyone: { WATCH: { stopAt: v.number() }, RESTART: {}, STOP: {} } },
    guards: { more: "It has ticked enough." },
    states: {
      start: { on: { WATCH: { to: "watching", effect: "watch" } } },
      watching: {
        timers: { TICK: { after: TICK_MS } },
        on: {
          TICK: { guard: "more", effect: "tick" },
          RESTART: { to: "watching", effect: "restart" },
          STOP: { to: "stopped" },
        },
      },
      stopped: {},
    },
  },
  {
    callers: { anyone: () => true },
    guards: { more: (_ctx, { state }) => state.ticks < state.stopAt },
    effects: {
      watch: async (_ctx, { event }) => ({ kind: "watching", ticks: 0, stopAt: event.stopAt }),
      tick: async (_ctx, { state }) => ({ ...state, ticks: state.ticks + 1 }),
      restart: async (_ctx, { state }) => ({ ...state, ticks: 0 }),
    },
  },
);

export const room = defineMachine(
  schema,
  {
    name: "room",
    table: "rooms",
    callers: { anyone: "Anyone can." },
    events: { anyone: { OPEN: { inside: v.number() }, CLOSE: {} }, guest: { GUEST_LEFT: {} } },
    states: {
      start: { on: { OPEN: { to: "open", effect: "open" } } },
      open: {
        on: {
          // Every guest, found by a query. The ones that left refuse, and the room closes anyway.
          CLOSE: { to: "closed", effect: "close", sends: [{ machine: "guest", event: "ROOM_CLOSED", onRefused: "ignore" }] },
          GUEST_LEFT: { effect: "countOut" },
        },
      },
      closed: {},
    },
  },
  {
    callers: { anyone: () => true },
    effects: {
      open: async (_ctx, { event }) => ({ kind: "open", inside: event.inside }),
      close: async () => ({ kind: "closed", closedAt: Date.now() }),
      // `from` is the guest that sent it.
      countOut: async (_ctx, { state, from }) => ({ ...state, inside: state.inside - 1, lastLeft: from.id }),
    },
    links: {
      "guest.ROOM_CLOSED": {
        targets: async ({ db, id }) => (await db.query("guests").withIndex("by_room", (q) => q.eq("roomId", id)).take(100)).map((item) => item._id),
      },
    },
  },
);

export const guest = defineMachine(
  schema,
  {
    name: "guest",
    table: "guests",
    callers: { anyone: "Anyone can." },
    events: { anyone: { ARRIVE: {}, LEAVE: {} }, room: { ROOM_CLOSED: {} } },
    states: {
      start: { on: { ARRIVE: { to: "inside" } } },
      inside: {
        on: {
          // A closed room refuses the news, and the guest leaves anyway.
          LEAVE: { to: "left", effect: "leave", sends: [{ machine: "room", event: "GUEST_LEFT", onRefused: "ignore" }] },
          ROOM_CLOSED: { to: "sentHome" },
        },
      },
      left: {},
      sentHome: {},
    },
  },
  {
    callers: { anyone: () => true },
    effects: { leave: async () => ({ kind: "left", leftAt: Date.now() }) },
    links: { "room.GUEST_LEFT": { targets: ({ row }) => row.roomId } },
  },
);

// KICK sends HIT to itself, and each HIT sends another until it's counted to
// stopAt: a cycle that ends, or (stopAt past the depth limit) one that
// doesn't. KICK_ALL tells every ping at once: a fan-out.
export const ping = defineMachine(
  schema,
  {
    name: "ping",
    table: "pings",
    callers: { anyone: "Anyone can." },
    events: { anyone: { CREATE: { stopAt: v.number() }, KICK: {}, KICK_ALL: {} }, ping: { HIT: {} } },
    guards: { more: "It has counted enough." },
    states: {
      start: { on: { CREATE: { to: "counting", effect: "begin" } } },
      counting: {
        on: {
          KICK: { sends: [{ machine: "ping", event: "HIT", onRefused: "rollback" }] },
          KICK_ALL: { sends: [{ machine: "ping", event: "HIT", onRefused: "rollback" }] },
          HIT: [{ guard: "more", effect: "count", sends: [{ machine: "ping", event: "HIT", onRefused: "rollback" }] }, { effect: "count" }],
        },
      },
    },
  },
  {
    callers: { anyone: () => true },
    guards: { more: (_ctx, { state }) => state.hits + 1 < state.stopAt },
    effects: {
      begin: async (_ctx, { event }) => ({ kind: "counting", hits: 0, stopAt: event.stopAt }),
      count: async (_ctx, { state }) => ({ ...state, hits: state.hits + 1 }),
    },
    links: {
      "ping.HIT": { targets: async ({ db, id, event }) => (event.type === "KICK_ALL" ? (await db.query("pings").take(500)).map((item) => item._id) : id) },
    },
  },
);

export const vault = defineMachine(
  schema,
  {
    name: "vault",
    table: "vaults",
    callers: { anyone: "Anyone can." },
    events: { anyone: { CREATE: { key: v.bytes(), version: v.int64(), weight: v.number() }, TOUCH: {} } },
    states: {
      start: { on: { CREATE: { to: "locked", effect: "lock" } } },
      // Stays put and changes nothing, so nothing is written.
      locked: { on: { TOUCH: {} } },
    },
  },
  {
    callers: { anyone: () => true },
    effects: { lock: async (_ctx, { event: { type: _, ...data } }) => ({ kind: "locked", ...data }) },
  },
);

export const machines = defineMachines(schema, [power, color, job, poll, room, guest, ping, vault], {
  timers: makeFunctionReference<"mutation", ObjectType<typeof timerArgs>>("fixtures/machines.fixture:fire"),
});
export const fire = internalMutationGeneric({ args: timerArgs, handler: machines.fire });
