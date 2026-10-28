// A separate test schema for timer contracts, not a deployed app table.
import { defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { defineMachine, defineMachines, deliveryArgs, machineTimers } from "@convex-dev/state-machines";

export const probeSchema = defineSchema({
  counters: defineTable({
    state: v.union(v.object({ kind: v.literal("running"), ticks: v.number() }), v.object({ kind: v.literal("done") })),
    stateTimers: machineTimers,
  }),
});
export const counter = defineMachine(
  probeSchema,
  {
    name: "counter",
    table: "counters",
    history: false,
    events: { server: { CREATE: {}, KEEP: {}, FINISH: {} } },
    guards: { never: "Deliberately refused." },
    states: {
      start: { on: { CREATE: { to: "running", effect: "start" } } },
      running: {
        timers: { TICK: { after: 1_000 }, REFUSED: { after: 1_500 } },
        on: {
          TICK: { effect: "tick" },
          REFUSED: { guard: "never" },
          KEEP: { effect: "keep" },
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
>("timerProbe.fixture:fire") as unknown as import("convex/server").FunctionReference<"mutation", "internal">;
export const probeCatalog = defineMachines(probeSchema, [counter], {
  mutation: mutationGeneric,
  internalMutation: internalMutationGeneric,
  internalQuery: internalQueryGeneric,
  deliver: fireRef,
});
const internal = probeCatalog.internalMutation;
export const fire = internal({ args: deliveryArgs, handler: probeCatalog.deliver });
export const create = internal({ args: {}, handler: async (ctx) => await counter.create(ctx, {}, { type: "CREATE" }) });
export const keep = internal({ args: { id: v.id("counters") }, handler: async (ctx, { id }) => await counter.send(ctx, id, { type: "KEEP" }) });
export const purge = internal({ args: { id: v.id("counters") }, handler: async (ctx, { id }) => await counter.purge(ctx, id, { force: true }) });

const publicMutation = probeCatalog.mutation;
export const publicCreate = publicMutation({ args: {}, handler: async (ctx) => await counter.create(ctx, {}, { type: "CREATE" } as never) });
