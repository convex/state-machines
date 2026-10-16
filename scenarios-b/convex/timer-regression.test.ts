import { defineSchema, defineTable } from "convex/server";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineMachine, defineMachines, machineTables } from "../../convex/lib/machine";

// A small reproduction of the v4 regression, kept separate from the ports'
// deadline workaround. No edits to the shared library or deployed schema.
const schema = defineSchema({
  ...machineTables,
  offers: defineTable({
    state: v.union(v.object({ kind: v.literal("offered"), round: v.number() }), v.object({ kind: v.literal("finished") })),
  }),
});
const offer = defineMachine(schema, {
  name: "offer", table: "offers",
  events: { server: { CREATE: {}, REOFFER: {} } },
  states: {
    start: { on: { CREATE: { to: "offered", effect: "first" } } },
    offered: {
      timers: { ELAPSED: { after: 30_000 } },
      on: {
        REOFFER: { to: "offered", effect: "next" },
        ELAPSED: { to: "offered", effect: "next" },
      },
    },
    finished: {},
  },
}, {
  effects: {
    first: async () => ({ kind: "offered", round: 0 }),
    next: async (_ctx, { state }) => ({ kind: "offered", round: state.round + 1 }),
  },
});
const machines = defineMachines(schema, [offer], { timers: "machines:fire" });
// We deliver the timer explicitly below, so this reproduction doesn't need
// deployed function modules or a second backend.
const modules = import.meta.glob("./_generated/*.*s");
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function setup() {
  const t = convexTest(schema, modules);
  const created = await t.run((ctx) => offer.createServer(ctx, {}, { type: "CREATE" }));
  if (created.status !== "done") throw new Error("Not created.");
  const timers = () => t.run((ctx) => ctx.db.query("machineTimers").collect());
  return { t, id: created.id, timers };
}

test("v4: an explicit same-kind target keeps the original after deadline", async () => {
  const p = await setup();
  const [before] = await p.timers();
  vi.setSystemTime(Date.now() + 15_000);
  await p.t.run((ctx) => offer.sendServer(ctx, p.id, { type: "REOFFER" }));
  expect(await p.timers()).toEqual([before]);
  expect(before.dueAt).toBe(Date.now() + 15_000);
});

test("v4: after a timer targets its own kind, no second timer is armed", async () => {
  const p = await setup();
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  const result = await p.t.run(async (ctx) => {
    // Keep the test's pending callback from delivering a second time. Its
    // timer row still exists, so the library runs the real delivery below.
    await ctx.scheduler.cancel(timer.job);
    return await machines.fire(ctx, { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "done", to: "offered" });
  expect((await p.t.run((ctx) => ctx.db.get("offers", p.id)))!.state).toEqual({ kind: "offered", round: 1 });
  expect(await p.timers()).toEqual([]);
});
