import { defineSchema, defineTable, internalMutationGeneric as internalMutation, internalQueryGeneric as internalQuery, mutationGeneric as mutation } from "convex/server";
import { validate } from "convex-helpers/validators";
import { convexTest } from "convex-test";
import { v } from "convex/values";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineMachine, defineMachines, machineTimers } from "@convex-dev/state-machines";
import { asInternal } from "@convex-dev/state-machines/test";
import { components, internal } from "./_generated/api";
import { withComponent } from "./test.setup";

// The library's timer and definition rules, outside any scenario, on a
// schema of their own so the app's schema never changes for them.
const schema = defineSchema({
  offers: defineTable({
    state: v.union(v.object({ kind: v.literal("offered"), round: v.number() }), v.object({ kind: v.literal("finished") })),
    stateTimers: machineTimers,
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
const component = components.stateMachines;
const machines = defineMachines(schema, [offer], { mutation, internalMutation, internalQuery, deliver });
// The timer tests deliver explicitly, so this file needs no deployed
// function modules or a second backend.
const modules = import.meta.glob("./_generated/*.*s");
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

async function setup() {
  const t = withComponent(convexTest(schema, modules));
  const created = await t.run(async (ctx) => offer.create(await asInternal(machines, ctx), {}, { type: "CREATE" }));
  if (created.status !== "done") throw new Error("Not created.");
  const timers = () => t.run(async (ctx) => (await ctx.db.get("offers", created.id))!.stateTimers);
  return { t, id: created.id, timers };
}

test("a stay keeps the after deadline; renewal needs an at field", async () => {
  const p = await setup();
  const [before] = await p.timers();
  vi.setSystemTime(Date.now() + 15_000);
  await p.t.run(async (ctx) => offer.send(await asInternal(machines, ctx), p.id, { type: "REOFFER" }));
  const [after] = await p.timers();
  expect(after.dueAt).toBe(before.dueAt);
  expect(after.job).toBe(before.job);
});

test("a stay-put after timer re-arms periodically", async () => {
  const p = await setup();
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  const result = await p.t.run(async (ctx) => {
    // Keep the test's pending callback from delivering a second time. Its
    // timer is still on the row, so the library runs the real delivery below.
    await ctx.scheduler.cancel(timer.job);
    return await machines.deliver(await asInternal(machines, ctx), { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "done" });
  expect((await p.t.run((ctx) => ctx.db.get("offers", p.id)))!.state).toEqual({ kind: "offered", round: 1 });
  const [next] = await p.timers();
  expect(next.dueAt).toBe(Date.now() + 30_000);
  expect(next.job).not.toBe(timer.job);
});

test("a refused timer is spent, and logged with history off", async () => {
  const p = await setup();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const [timer] = await p.timers();
  vi.setSystemTime(timer.dueAt);
  keepTicking.mockReturnValueOnce(false);
  const result = await p.t.run(async (ctx) => {
    await ctx.scheduler.cancel(timer.job);
    return machines.deliver(await asInternal(machines, ctx), { machine: "offer", id: p.id, event: "ELAPSED", dueAt: timer.dueAt });
  });
  expect(result).toMatchObject({ status: "rejected", reasons: ["Ticking is paused."] });
  expect(await p.timers()).toEqual([]);
  // `history: false` records nothing, so the refusal goes to the logs.
  expect(log).toHaveBeenCalledWith(`offer ${p.id}: refused ELAPSED. Ticking is paused.`);
});

test("the catalog allows rollback below an isolated timer delivery", () => {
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
  expect(() => defineMachines(schema, [chained], { mutation, internalMutation, internalQuery, deliver, component })).not.toThrow();
});

test("an event can't have two sender groups", () => {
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

test("an event from a machine can't declare a payload: the receiver reads the sender's row", () => {
  expect(() => defineMachine(schema, {
    name: "payloadProbe", table: "offers",
    events: { server: { CREATE: {} }, sender: { UPDATE: { revision: v.string() } } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { on: { UPDATE: {} } }, finished: {},
    },
  }, {})).toThrow(/no payload, read its row/);
});

test.each([0, -1, Infinity, NaN])("after %s is refused at definition", (after) => {
  expect(() => defineMachine(schema, {
    name: "delayProbe", table: "offers",
    events: { server: { CREATE: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { timers: { ELAPSED: { after } }, on: { ELAPSED: {} } }, finished: {},
    },
  }, {})).toThrow(/finite and above 0/);
});

test("an empty on and a self-target are definition errors", () => {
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

// A link can return to the sender and move it on. send reports that final
// row, while history records each transition.
test("send returns the row's state after its links", async () => {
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
  const catalog = defineMachines(schema, [sender], { mutation, internalMutation, internalQuery, component });
  const t = withComponent(convexTest(schema, modules));
  const created = await t.run(async (ctx) => sender.create(await asInternal(catalog, ctx), {}, { type: "CREATE" }));
  if (created.status !== "done") throw new Error("Not created.");
  expect(await t.run(async (ctx) => sender.send(await asInternal(catalog, ctx), created.id, { type: "GO" })))
    .toMatchObject({ status: "done", from: "offered", to: "finished" });
  expect((await t.run((ctx) => ctx.db.get("offers", created.id)))!.state.kind).toBe("finished");
});

test("an empty transition list is a definition error", () => {
  expect(() => defineMachine(schema, {
    name: "emptyList", table: "offers", events: { server: { CREATE: {}, GO: {} } },
    states: {
      start: { on: { CREATE: { to: "finished" } } },
      offered: { on: { GO: [] } }, finished: {},
    },
  } as never, {} as never)).toThrow(/empty list/);
});

test("the catalog's send validator only accepts declared created tables", () => {
  const result = { status: "done", from: "offered", to: "finished", created: {} };
  expect(validate(offer.results.send, result)).toBe(true);
  // This machine creates nothing, even though offers is a machine table.
  expect(validate(offer.results.send, { ...result, created: { offers: [] } })).toBe(false);
});
