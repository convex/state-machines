import { defineSchema, defineTable, internalMutationGeneric as internalMutation, mutationGeneric as mutation } from "convex/server";
import { validate } from "convex-helpers/validators";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineMachine, defineMachines, machineTables } from "../../convex/lib/machine";
import { asInternal } from "../../convex/test.setup";
import { internal } from "./_generated/api";

// v7 timer semantics, separate from the ports' explicit countdown data.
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
const deliver = internal.machines.deliver;
const machines = defineMachines(schema, [offer], { mutation, internalMutation, deliver });
// We deliver the timer explicitly below, so this reproduction doesn't need
// deployed function modules or a second backend.
const modules = import.meta.glob("./_generated/*.*s");
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

async function setup() {
  const t = convexTest(schema, modules);
  const created = await t.run(async (ctx) => offer.create(await asInternal(machines, ctx), {}, { type: "CREATE" }));
  if (created.status !== "done") throw new Error("Not created.");
  const timers = () => t.run((ctx) => ctx.db.query("machineTimers").collect());
  return { t, id: created.id, timers };
}

test("v7: a stay keeps the after deadline; renewal needs an at field", async () => {
  const p = await setup();
  const [before] = await p.timers();
  vi.setSystemTime(Date.now() + 15_000);
  await p.t.run(async (ctx) => offer.send(await asInternal(machines, ctx), p.id, { type: "REOFFER" }));
  const [after] = await p.timers();
  expect(after.dueAt).toBe(before.dueAt);
  expect(after.job).toBe(before.job);
});

test("v7: a stay-put after timer re-arms periodically", async () => {
  const p = await setup();
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  const result = await p.t.run(async (ctx) => {
    // Keep the test's pending callback from delivering a second time. Its
    // timer row still exists, so the library runs the real delivery below.
    await ctx.scheduler.cancel(timer.job);
    return await machines.deliver(await asInternal(machines, ctx), { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "done" });
  expect((await p.t.run((ctx) => ctx.db.get("offers", p.id)))!.state).toEqual({ kind: "offered", round: 1 });
  const [next] = await p.timers();
  expect(next.dueAt).toBe(Date.now() + 30_000);
  expect(next.job).not.toBe(timer.job);
});

test("v7: a refused timer is spent and recorded even with history off", async () => {
  const p = await setup();
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  keepTicking.mockReturnValueOnce(false);
  const result = await p.t.run(async (ctx) => {
    await ctx.scheduler.cancel(timer.job);
    return machines.deliver(await asInternal(machines, ctx), { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "rejected", reasons: ["Ticking is paused."] });
  expect(await p.timers()).toEqual([]);
  expect(await p.t.run((ctx) => ctx.db.query("machineHistory").collect())).toMatchObject([
    { kind: "refused", event: "ELAPSED", reasons: ["Ticking is paused."] },
  ]);
});

test("v7: the catalog allows rollback below an isolated timer delivery", () => {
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
  expect(() => defineMachines(schema, [chained], { mutation, internalMutation, deliver })).not.toThrow();
});

test("v7: an event still cannot have two sender groups", () => {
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

test("v7: machine events reject payloads at definition instead of accepting an untyped contract", () => {
  expect(() => defineMachine(schema, {
    name: "payloadProbe", table: "offers",
    events: { server: { CREATE: {} }, sender: { UPDATE: { revision: v.string() } } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { on: { UPDATE: {} } }, finished: {},
    },
  }, {})).toThrow(/no payload, read its row/);
});

test.each([0, -1, Infinity, NaN])("v7: after %s is refused at definition", (after) => {
  expect(() => defineMachine(schema, {
    name: "delayProbe", table: "offers",
    events: { server: { CREATE: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { timers: { ELAPSED: { after } }, on: { ELAPSED: {} } }, finished: {},
    },
  }, {})).toThrow(/finite and above 0/);
});

test("v7: an empty on and a self-target are definition errors", () => {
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

// A link can return to the sender and move it on. v7 reports that final row,
// while history still records each individual transition.
test("v7: send returns the row's state after its links", async () => {
  const sender = defineMachine(schema, {
    name: "sender", table: "offers", events: { server: { CREATE: {}, GO: {} }, sender: { FINISH: {} } },
    states: {
      start: { on: { CREATE: { to: "offered", effect: "first" } } },
      offered: { on: {
        GO: { sends: [{ machine: "sender", event: "FINISH", onRefused: "rollback" }] },
        FINISH: { to: "finished" },
      } },
      finished: {},
    },
  }, {
    effects: { first: async () => ({ kind: "offered", round: 0 }) },
    links: { "sender.FINISH": ({ id }) => id },
  });
  const catalog = defineMachines(schema, [sender], { mutation, internalMutation });
  const t = convexTest(schema, modules);
  const created = await t.run(async (ctx) => sender.create(await asInternal(catalog, ctx), {}, { type: "CREATE" }));
  if (created.status !== "done") throw new Error("Not created.");
  expect(await t.run(async (ctx) => sender.send(await asInternal(catalog, ctx), created.id, { type: "GO" })))
    .toMatchObject({ status: "done", from: "offered", to: "finished" });
  expect((await t.run((ctx) => ctx.db.get("offers", created.id)))!.state.kind).toBe("finished");
});

test("v7: an empty transition list is a definition error", () => {
  expect(() => defineMachine(schema, {
    name: "emptyList", table: "offers", events: { server: { CREATE: {}, GO: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { on: { GO: [] } }, finished: {},
    },
  } as never, {} as never)).toThrow(/empty list/);
});

test("v7: the catalog's send validator only accepts declared created tables", () => {
  const result = { status: "done", from: "offered", to: "finished", created: {} };
  expect(validate(offer.results.send, result)).toBe(true);
  // This machine creates nothing, even though offers is a machine table.
  expect(validate(offer.results.send, { ...result, created: { offers: [] } })).toBe(false);
});
