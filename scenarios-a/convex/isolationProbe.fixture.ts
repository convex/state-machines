// An isolated timer -> ignore -> rollback chain. v5 refused this catalog;
// v6 lets the receiver's failed agreement roll back on its own.
import { defineSchema, defineTable, internalMutationGeneric, makeFunctionReference, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { defineMachine, defineMachines, deliveryArgs, machineTables } from "../../convex/lib/machine";

const state = v.union(v.object({ kind: v.literal("running") }), v.object({ kind: v.literal("done") }));
export const isolationSchema = defineSchema({
  ...machineTables,
  sources: defineTable({ state }),
  receivers: defineTable({ state }),
  notes: defineTable({ text: v.string() }),
});
const source = defineMachine(
  isolationSchema,
  {
    name: "source",
    table: "sources",
    events: { server: { CREATE: {}, GO: {} }, receiver: { BACK: {} } },
    states: {
      start: { on: { CREATE: { to: "running" } } },
      running: {
        timers: { TICK: { after: 1_000 } },
        on: {
          TICK: { to: "done", effect: "finish", sends: [{ machine: "receiver", event: "HOP", onRefused: "ignore" }] },
          GO: { sends: [{ machine: "receiver", event: "HOP", onRefused: "ignore" }] },
          BACK: { to: "done" },
        },
      },
      done: {},
    },
  },
  {
    effects: {
      finish: async (ctx) => {
        await ctx.db.insert("notes", { text: "source" });
        return { kind: "done" };
      },
    },
    links: { "receiver.HOP": async ({ db }) => (await db.query("receivers").collect()).map((row) => row._id) },
  },
);
const receiver = defineMachine(
  isolationSchema,
  {
    name: "receiver",
    table: "receivers",
    events: { server: { CREATE: {} }, source: { HOP: {} } },
    states: {
      start: { on: { CREATE: { to: "running" } } },
      running: { on: { HOP: { effect: "note", sends: [{ machine: "source", event: "BACK", onRefused: "rollback" }] } } },
      done: {},
    },
  },
  {
    effects: {
      note: async (ctx) => {
        await ctx.db.insert("notes", { text: "receiver" });
        return { kind: "running" };
      },
    },
    links: { "source.BACK": async ({ db }) => (await db.query("sources").collect()).map((row) => row._id) },
  },
);
const delivery = makeFunctionReference<"mutation">("isolationProbe.fixture:deliver") as unknown as import("convex/server").FunctionReference<
  "mutation",
  "internal"
>;
const catalog = defineMachines(isolationSchema, [source, receiver], {
  mutation: mutationGeneric,
  internalMutation: internalMutationGeneric,
  deliver: delivery,
});
const internal = catalog.internalMutation;
export const deliver = internal({ args: deliveryArgs, handler: catalog.deliver });
export const create = internal({
  args: {},
  handler: async (ctx) => {
    await source.create(ctx, {}, { type: "CREATE" });
    await receiver.create(ctx, {}, { type: "CREATE" });
  },
});

// Unlike TICK, GO stays running until the receiver links back to finish it.
export const go = internal({
  args: {},
  handler: async (ctx) => await source.send(ctx, (await ctx.db.query("sources").unique())!._id, { type: "GO" }),
});
