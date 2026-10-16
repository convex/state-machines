// An isolated timer -> ignore -> rollback chain. v5 refused this catalog;
// v6 lets the receiver's failed agreement roll back on its own.
import { defineSchema, defineTable, internalMutationGeneric, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { customMutation } from "convex-helpers/server/customFunctions";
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
    events: { server: { CREATE: {} }, receiver: { BACK: {} } },
    states: {
      start: { on: { CREATE: { to: "running" } } },
      running: {
        timers: { TICK: { after: 1_000 } },
        on: {
          TICK: { to: "done", effect: "finish", sends: [{ machine: "receiver", event: "HOP", onRefused: "ignore" }] },
          BACK: {},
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
const delivery = makeFunctionReference<"mutation">("isolationProbe.fixture:deliver");
const catalog = defineMachines(isolationSchema, [source, receiver], { deliver: delivery });
const internal = customMutation(internalMutationGeneric, catalog.internal);
export const deliver = internal({ args: deliveryArgs, handler: catalog.deliver });
export const create = internal({
  args: {},
  handler: async (ctx) => {
    await source.create(ctx, {}, { type: "CREATE" });
    await receiver.create(ctx, {}, { type: "CREATE" });
  },
});
