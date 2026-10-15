import { internalMutationGeneric } from "convex/server";
import { v } from "convex/values";
import { components } from "../_generated/api";
import { machinesFor, timerArgs } from "../lib/machine";
import fixtureSchema from "./schema.fixture";

// Machines on the fixture tables, for the library's tests. Two dots in the
// name, so none of this deploys.
const fixtures = machinesFor(fixtureSchema, {
  store: components.machineStore,
  timers: "fixtures/machines.fixture:fire",
});
export const fire = internalMutationGeneric({ args: timerArgs, handler: fixtures.timer as never });

/** A ctx as the app's internalMutation would give it: allowed to send server events. */
export const asServer = <Ctx extends { db: unknown }>(ctx: Ctx) => ({ ...ctx, ...fixtures.serverCtx(ctx) });
/** As the app's public mutation would. */
export const asPublic = <Ctx extends { db: unknown }>(ctx: Ctx) => ({ ...ctx, ...fixtures.publicCtx(ctx) });

// Two independent machines on one row: `lamps.powerState` and `lamps.colorState`.
export const power = fixtures.defineMachine(
  {
    name: "power",
    table: "lamps",
    field: "powerState",
    initial: "off",
    events: { public: { TURN_ON: {}, TURN_OFF: {} } },
    states: {
      off: { on: { TURN_ON: { to: "on", effect: "switchOn" } } },
      on: { on: { TURN_OFF: { to: "off" } } },
    },
  },
  { effects: { switchOn: async () => ({ since: Date.now() }) } },
);
export const color = fixtures.defineMachine(
  {
    name: "color",
    table: "lamps",
    field: "colorState",
    initial: ["white", "colored"],
    events: { public: { PAINT: { hue: v.number() }, RESET: {} } },
    states: {
      white: { on: { PAINT: { to: "colored", effect: "paint" } } },
      colored: { on: { PAINT: { effect: "paint" }, RESET: { to: "white" } } },
    },
  },
  { effects: { paint: async (_ctx, { event }) => ({ hue: event.hue }) } },
);

export const HEARTBEAT_MS = 10_000;
export const MAX_RUN_MS = 60_000;

export const job = fixtures.defineMachine(
  {
    name: "job",
    table: "jobs",
    // Created queued, or straight into waiting with its retry time.
    initial: ["queued", "waiting"],
    events: {
      public: { CANCEL: {} },
      // The worker's reports: only an internal mutation sends these.
      server: { START: {}, HEARTBEAT: { note: v.string() }, FINISH: {} },
    },
    guards: { retriesLeft: "It has had 3 attempts." },
    states: {
      queued: {
        on: { START: { to: "running", effect: "start" }, CANCEL: { to: "failed", effect: "cancel" } },
      },
      running: {
        timers: {
          // Due at the time in the data: a heartbeat moves it.
          STALLED: { at: "deadline" },
          // A second timer, a fixed time after the job started running.
          TOO_LONG: { after: MAX_RUN_MS },
        },
        on: {
          // Stays running: returns only what changes.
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
      waiting: {
        timers: { RETRY: { at: "retryAt" } },
        on: { RETRY: { to: "running", effect: "start" } },
      },
      done: {},
      failed: {},
    },
  },
  {
    guards: { retriesLeft: (_ctx, { state }) => state.attempt < 3 },
    effects: {
      start: async (_ctx, { state }) => ({
        attempt: (state.kind === "waiting" ? state.attempt : 0) + 1,
        deadline: Date.now() + HEARTBEAT_MS,
        note: "",
      }),
      beat: async (_ctx, { event }) => ({ deadline: Date.now() + HEARTBEAT_MS, note: event.note }),
      finish: async (_ctx, { state }) => ({ attempt: state.attempt }),
      // 4, 16 seconds: the due time is the state's own data.
      backOff: async (_ctx, { state }) => ({ attempt: state.attempt, retryAt: Date.now() + 1_000 * 4 ** state.attempt }),
      giveUp: async (_ctx, { state, event }) => ({ attempt: state.attempt, reason: event.type }),
      cancel: async () => ({ attempt: 0, reason: "cancelled" }),
    },
  },
);

export const room = fixtures.defineMachine(
  {
    name: "room",
    table: "rooms",
    initial: "open",
    events: { public: { CLOSE: {} }, guest: { GUEST_LEFT: { guest: v.id("guests") } } },
    states: {
      open: {
        on: {
          CLOSE: { to: "closed", effect: "close", sends: "guest.ROOM_CLOSED" },
          GUEST_LEFT: { effect: "countOut" },
        },
      },
      closed: {},
    },
  },
  {
    effects: {
      // Fan-out: every guest of the room, found by a query, including ones
      // that already left (they refuse, and the room closes anyway).
      close: async (ctx, { id, send }) => {
        const guests = await ctx.db.query("guests").withIndex("by_room", (q) => q.eq("roomId", id)).take(100);
        send(guest, guests.map((item) => item._id), { type: "ROOM_CLOSED" });
        return { closedAt: Date.now() };
      },
      // The payload is typed: `event.guest` is an Id<"guests">.
      countOut: async (_ctx, { state, event }) => ({ inside: state.inside - 1, lastLeft: event.guest }),
    },
    history: {},
  },
);

export const guest = fixtures.defineMachine(
  {
    name: "guest",
    table: "guests",
    initial: "inside",
    events: { public: { LEAVE: {} }, room: { ROOM_CLOSED: {} } },
    states: {
      inside: {
        on: {
          LEAVE: { to: "left", effect: "leave", sends: "room.GUEST_LEFT" },
          ROOM_CLOSED: { to: "sentHome" },
        },
      },
      left: {},
      sentHome: {},
    },
  },
  {
    effects: {
      leave: async (_ctx, { id, row, send }) => {
        send(room, row.roomId, { type: "GUEST_LEFT", guest: id });
        return { leftAt: Date.now() };
      },
    },
    history: {},
  },
);
