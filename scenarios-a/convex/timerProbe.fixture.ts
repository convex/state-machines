// A separate test schema for timer contracts, not a deployed app table.
import { defineSchema, defineTable, internalMutationGeneric, makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { customMutation } from "convex-helpers/server/customFunctions";
import { defineMachine, defineMachines, machineTables, timerArgs } from "../../convex/lib/machine";

export const probeSchema = defineSchema({
  ...machineTables,
  counters: defineTable({ state: v.union(v.object({ kind: v.literal("running"), ticks: v.number() }), v.object({ kind: v.literal("done") })) }),
});
export const counter = defineMachine(
  probeSchema,
  {
    name: "counter",
    table: "counters",
    history: false,
    events: { server: { CREATE: {}, REENTER: {}, FINISH: {} } },
    guards: { never: "Deliberately refused." },
    states: {
      start: { on: { CREATE: { to: "running", effect: "start" } } },
      running: {
        timers: { TICK: { after: 1_000 }, REFUSED: { after: 1_500 } },
        on: {
          TICK: { effect: "tick" },
          REFUSED: { guard: "never" },
          REENTER: { to: "running", effect: "keep" },
          FINISH: { to: "done" },
        },
      },
      done: {},
    },
  },
  {
    guards: { never: () => false },
    effects: {
      start: async () => ({ kind: "running", ticks: 0 }),
      tick: async (_ctx, { state }) => ({ ...state, ticks: state.ticks + 1 }),
      keep: async (_ctx, { state }) => state,
    },
  },
);
const fireRef = makeFunctionReference<
  "mutation",
  {
    machine: string;
    id: string;
    event: string;
    dueAt: number;
  }
>("timerProbe.fixture:fire");
export const probeCatalog = defineMachines(probeSchema, [counter], { timers: fireRef });
const internal = customMutation(internalMutationGeneric, probeCatalog.internal);
export const fire = internalMutationGeneric({ args: timerArgs, handler: probeCatalog.fire });
export const create = internal({ args: {}, handler: async (ctx) => await counter.create(ctx, {}, { type: "CREATE" }) });
export const reenter = internal({ args: { id: v.id("counters") }, handler: async (ctx, { id }) => await counter.send(ctx, id, { type: "REENTER" }) });
export const purge = internal({ args: { id: v.id("counters") }, handler: async (ctx, { id }) => await counter.purge(ctx, id, { force: true }) });

const publicMutation = customMutation(mutationGeneric, probeCatalog.guard);
export const publicCreate = publicMutation({ args: {}, handler: async (ctx) => await counter.create(ctx, {}, { type: "CREATE" } as never) });
