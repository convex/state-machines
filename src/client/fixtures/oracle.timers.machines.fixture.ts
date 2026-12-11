import { componentsGeneric, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { ComponentApi } from "../../component/_generated/component.js";
import { defineMachine, defineMachines } from "../machine.js";
import schema from "./oracle.timers.schema.fixture.js";

// Machines for the deadline timers oracle (timers.oracle.test.ts): two with
// the same rules on two tables, whose timer steps each row's `mode` breaks or
// sticks, as a deploy with a bug would. Two dots in the name, so none of this
// deploys.

const components = componentsGeneric() as unknown as { stateMachines: ComponentApi };

/** TICK's period and DUE's in `ticking`: the library sets each to now + this. Not multiples, so the two never fall due together. */
export const TICK_MS = 60_000;
export const END_MS = 150_000;
/** What a broken row's timer step throws. */
export const BROKEN = "The row is broken.";

const rules = <const Name extends string, const Table extends "jobs" | "alarms">(name: Name, table: Table) =>
  ({
    name,
    table,
    callers: { user: "Not your row." },
    events: { user: { MAKE: {}, OPEN: {}, PLAN: { dueBy: v.number() }, START: {}, SET: { dueBy: v.number() }, POKE: {}, STOP: {} } },
    guards: { stuck: "The row isn't stuck." },
    states: {
      start: { on: { MAKE: { to: "idle" }, OPEN: { to: "ticking" }, PLAN: { to: "waiting", effect: "set" } } },
      idle: { on: { START: { to: "ticking" }, SET: { to: "waiting", effect: "set" } } },
      ticking: {
        timers: { TICK: { at: "tickBy", after: TICK_MS }, DUE: { at: "endBy", after: END_MS } },
        on: { TICK: { effect: "tick" }, DUE: { to: "idle", effect: "finish" }, POKE: { effect: "poke" }, STOP: { to: "idle" }, SET: { to: "waiting", effect: "set" } },
      },
      waiting: {
        timers: { DUE: { at: "dueBy" } },
        on: { DUE: [{ guard: "stuck", effect: "keep" }, { to: "idle", effect: "finish" }], SET: { effect: "set" }, POKE: {}, STOP: { to: "idle" }, START: { to: "ticking" } },
      },
    },
  }) as const;

type Row = { mode: "ok" | "broken" | "stuck" };
const code = {
  callers: { user: () => true },
  guards: { stuck: (_ctx: unknown, { row }: { row: Row }) => row.mode === "stuck" },
  effects: {
    set: async (_ctx: unknown, { event }: { event: { dueBy: number } }) => ({ kind: "waiting", dueBy: event.dueBy }),
    // Returns its own idea of both deadlines: the library re-arms tickBy and keeps endBy, whatever it says.
    tick: async (_ctx: unknown, { row, state }: { row: Row; state: { tickBy: number; endBy: number } }) => {
      if (row.mode === "broken") throw new Error(BROKEN);
      return { kind: "ticking", tickBy: state.tickBy, endBy: state.endBy + 1 };
    },
    // Leaves both deadlines out: the library keeps them.
    poke: async () => ({ kind: "ticking" }),
    keep: async (_ctx: unknown, { state }: { state: object }) => state,
    finish: async (_ctx: unknown, { row }: { row: Row }) => {
      if (row.mode === "broken") throw new Error(BROKEN);
      return { kind: "idle" };
    },
  },
};

export const job = defineMachine(schema, rules("job", "jobs"), code as never);
export const alarm = defineMachine(schema, rules("alarm", "alarms"), code as never);

const ref = (name: string) => makeFunctionReference(`fixtures/oracle.timers.machines.fixture:${name}`) as never;
export const timedMachines = defineMachines(schema, [job, alarm], {
  component: components.stateMachines,
  functions: { deliverEvent: ref("deliverEvent"), findDueTimers: ref("findDueTimers"), deliverDueTimers: ref("deliverDueTimers") },
});
export const { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop } = timedMachines.defineFunctions();
