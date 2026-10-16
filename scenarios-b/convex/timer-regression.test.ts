import { defineSchema, defineTable, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineMachine, defineMachines, machineTables } from "../../convex/lib/machine";

// v6 timer semantics, separate from the ports' explicit countdown data.
// This isolated schema never changes the app's schema.
const schema = defineSchema({
  ...machineTables,
  offers: defineTable({
    state: v.union(v.object({ kind: v.literal("offered"), round: v.number() }), v.object({ kind: v.literal("finished") })),
  }),
});
const keepTicking = vi.fn(() => true);
const offer = defineMachine(schema, {
  name: "offer", table: "offers", history: false,
  guards: { keepTicking: "Ticking is paused." },
  events: { server: { CREATE: {}, REOFFER: {} } },
  states: {
    start: { on: { CREATE: { to: "offered", effect: "first" } } },
    offered: {
      timers: { ELAPSED: { after: 30_000 } },
      on: {
        REOFFER: { effect: "next" },
        ELAPSED: { guard: "keepTicking", effect: "next" },
      },
    },
    finished: {},
  },
}, {
  guards: { keepTicking },
  effects: {
    first: async () => ({ kind: "offered", round: 0 }),
    next: async (_ctx, { state }) => ({ kind: "offered", round: state.round + 1 }),
  },
});
const machines = defineMachines(schema, [offer], { deliver: makeFunctionReference("machines:deliver") });
// We deliver the timer explicitly below, so this reproduction doesn't need
// deployed function modules or a second backend.
const modules = import.meta.glob("./_generated/*.*s");
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

async function setup() {
  const t = convexTest(schema, modules);
  const created = await t.run((ctx) => offer.create({ ...ctx, ...machines.internal.input(ctx).ctx }, {}, { type: "CREATE" }));
  if (created.status !== "done") throw new Error("Not created.");
  const timers = () => t.run((ctx) => ctx.db.query("machineTimers").collect());
  return { t, id: created.id, timers };
}

test("v6: a stay keeps the after deadline; renewal needs an at field", async () => {
  const p = await setup();
  const [before] = await p.timers();
  vi.setSystemTime(Date.now() + 15_000);
  await p.t.run((ctx) => offer.send({ ...ctx, ...machines.internal.input(ctx).ctx }, p.id, { type: "REOFFER" }));
  const [after] = await p.timers();
  expect(after.dueAt).toBe(before.dueAt);
  expect(after.job).toBe(before.job);
});

test("v6: a stay-put after timer re-arms periodically", async () => {
  const p = await setup();
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  const result = await p.t.run(async (ctx) => {
    // Keep the test's pending callback from delivering a second time. Its
    // timer row still exists, so the library runs the real delivery below.
    await ctx.scheduler.cancel(timer.job);
    return await machines.deliver({ ...ctx, ...machines.internal.input(ctx).ctx }, { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "done" });
  expect((await p.t.run((ctx) => ctx.db.get("offers", p.id)))!.state).toEqual({ kind: "offered", round: 1 });
  const [next] = await p.timers();
  expect(next.dueAt).toBe(Date.now() + 30_000);
  expect(next.job).not.toBe(timer.job);
});

test("v6: a refused timer is spent and recorded even with history off", async () => {
  const p = await setup();
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  keepTicking.mockReturnValueOnce(false);
  const result = await p.t.run(async (ctx) => {
    await ctx.scheduler.cancel(timer.job);
    return machines.deliver({ ...ctx, ...machines.internal.input(ctx).ctx }, { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "rejected", reasons: ["Ticking is paused."] });
  expect(await p.timers()).toEqual([]);
  expect(await p.t.run((ctx) => ctx.db.query("machineHistory").collect())).toMatchObject([
    { kind: "refused", event: "ELAPSED", reasons: ["Ticking is paused."] },
  ]);
});

test("v6: the catalog allows rollback below an isolated timer delivery", () => {
  const chained = defineMachine(schema, {
    name: "chained", table: "offers",
    events: { server: { CREATE: {} }, chained: { PULSE: {}, AGAIN: {} } },
    states: {
      start: { on: { CREATE: { to: "offered", effect: "first" } } },
      offered: {
        timers: { ELAPSED: { after: 30_000 } },
        on: {
          ELAPSED: { sends: [{ machine: "chained", event: "PULSE", onRefused: "ignore" }] },
          PULSE: { sends: [{ machine: "chained", event: "AGAIN", onRefused: "rollback" }] },
          AGAIN: {},
        },
      },
      finished: {},
    },
  }, {
    effects: { first: async () => ({ kind: "offered", round: 0 }) },
    links: { "chained.PULSE": ({ id }) => id, "chained.AGAIN": ({ id }) => id },
  });
  expect(() => defineMachines(schema, [chained], { deliver: makeFunctionReference("machines:deliver") })).not.toThrow();
});

test("v6: an event still cannot have two sender groups", () => {
  expect(() => defineMachine(schema, {
    name: "duplicate", table: "offers",
    callers: { user: "User only." },
    events: { user: { CREATE: {} }, server: { CREATE: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: {}, finished: {},
    },
  }, { callers: { user: () => true } })).toThrow(/event is declared under two senders/i);
});

test("v6: machine events reject payloads at definition instead of accepting an untyped contract", () => {
  expect(() => defineMachine(schema, {
    name: "payloadProbe", table: "offers",
    events: { server: { CREATE: {} }, sender: { UPDATE: { revision: v.string() } } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { on: { UPDATE: {} } }, finished: {},
    },
  }, {})).toThrow(/no payload, read its row/);
});

test.each([0, -1, Infinity, NaN])("v6: after %s is refused at definition", (after) => {
  expect(() => defineMachine(schema, {
    name: "delayProbe", table: "offers",
    events: { server: { CREATE: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { timers: { ELAPSED: { after } }, on: { ELAPSED: {} } }, finished: {},
    },
  }, {})).toThrow(/finite and above 0/);
});

test("v6: an empty on and a self-target are definition errors", () => {
  const rules = {
    name: "stateProbe", table: "offers",
    events: { server: { CREATE: {}, AGAIN: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { on: { AGAIN: { to: "offered" } } }, finished: { on: {} },
    },
  } as const;
  expect(() => defineMachine(schema, rules as never, {} as never)).toThrow(/on: \{\}/);
  expect(() => defineMachine(schema, rules as never, {} as never)).toThrow(/goes to its own state/);
});
