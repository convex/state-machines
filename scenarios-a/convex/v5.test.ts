import { codeOf } from "./test.code";
import { defineSchema, internalMutationGeneric, mutationGeneric, defineTable, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { defineMachine, defineMachines, machineTables } from "../../convex/lib/machine";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { job } from "./job/job";
import { fulfillment } from "./order/fulfillment";
import { WINDOW_MS, payment } from "./order/payment";
import { advance, created, errorOf, historyOf, initConvexTest, internalRun, modules } from "./test.setup";
import { probeSchema } from "./timerProbe.fixture";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const caught = makeFunctionReference<"mutation", { orderId: Id<"orders"> }>("writes.fixture:caughtPaymentError");
const publicServer = makeFunctionReference<"mutation", { orderId: Id<"orders"> }>("writes.fixture:publicServer");
const internalPlace = makeFunctionReference<"mutation", { customerId: string; productId: Id<"products"> }>("writes.fixture:internalPlace");

async function orderSetup() {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const productId = await t.run((ctx) => ctx.db.insert("products", { name: "Mug", price: 12, stock: 5 }));
  const id = await created(ana.mutation(api.order.orders.placeOrder, { lines: [{ productId, quantity: 1 }] }));
  return { t, ana, productId, id };
}

test("a caught machine error still rolls back stock, state, history and the handler's later writes", async () => {
  const s = await orderSetup();
  const before = await historyOf(s.t, "payment", s.id);
  const original = codeOf(payment).effects.cancelFree;
  vi.spyOn(codeOf(payment).effects, "cancelFree").mockImplementationOnce(async (ctx, args) => {
    await original(ctx, args);
    throw new Error("failure after restocking");
  });
  expect(await errorOf(s.ana.mutation(caught, { orderId: s.id }))).toContain("failure after restocking");
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({ paymentState: { kind: "awaiting" } });
  expect(await historyOf(s.t, "payment", s.id)).toEqual(before);
  expect(await s.t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
  expect(await s.ana.mutation(caught, { orderId: s.id })).toEqual({ status: "done", from: "awaiting", to: "voided", created: {} });
});

test("the internal brand survives destructuring and never bypasses the customer's birth role", async () => {
  const s = await orderSetup();
  expect(await errorOf(s.ana.mutation(publicServer, { orderId: s.id }))).toMatchObject({ code: "INTERNAL_ONLY" });
  expect(await s.t.mutation(internalPlace, { customerId: "ana", productId: s.productId })).toMatchObject({ status: "rejected", code: "NOT_ALLOWED" });
  expect(await s.ana.mutation(internalPlace, { customerId: "ana", productId: s.productId })).toMatchObject({ status: "done" });
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 3 });
});

test("bounded history pruning leaves the independent provider inbox intact", async () => {
  const s = await orderSetup();
  await s.t.mutation(internal.order.orders.providerEvent, { orderId: s.id, eventId: "auth", event: { type: "AUTHORISED", authorisationId: "a1" } });
  // More than a batch: pruning must stay bounded and tell the operator to continue.
  await s.t.run(async (ctx) => {
    for (let i = 0; i < 501; i++)
      await ctx.db.insert("machineHistory", {
        machine: "payment",
        subject: s.id,
        kind: "step",
        event: "PROBE",
        from: "awaiting",
        to: "awaiting",
        by: "server",
        reasons: [],
      });
  });
  const before = Date.now() + 1_000;
  const pruned = await s.t.mutation(internal.machines.pruneHistory, { before });
  expect(pruned).toEqual({ deleted: 500, more: true });
  expect(await s.t.mutation(internal.machines.pruneHistory, { before })).toEqual({ deleted: 4, more: false });
  expect(await historyOf(s.t, "payment", s.id)).toEqual([]);
  expect(await s.t.run((ctx) => ctx.db.query("providerEvents").collect())).toHaveLength(1);
  expect(
    await s.t.mutation(internal.order.orders.providerEvent, { orderId: s.id, eventId: "auth", event: { type: "AUTHORISED", authorisationId: "a1" } }),
  ).toEqual({ status: "duplicate" });
});

test("job history is disabled while its lifecycle and timer still work", async () => {
  const s = await orderSetup();
  const id = await created(s.ana.mutation(api.job.jobs.enqueue, { prompt: "cat" }));
  await s.t.mutation(internal.job.jobs.claim, { workerId: "w1" });
  await s.t.mutation(internal.job.jobs.heartbeat, { jobId: id, attempt: 1 });
  expect(await historyOf(s.t, "job", id)).toEqual([]);
  await internalRun(s.t, (ctx) => job.purge(ctx, id, { force: true }));
  expect(await historyOf(s.t, "job", id)).toMatchObject([{ kind: "purged" }]);
});

const probeFire = makeFunctionReference<"mutation", { machine: string; id: string; event: string; dueAt: number }>("timerProbe.fixture:fire");
const probeCreate = makeFunctionReference<"mutation", {}, { status: "done"; id: string }>("timerProbe.fixture:create");
const probeKeep = makeFunctionReference<"mutation", { id: string }>("timerProbe.fixture:keep");
const probePurge = makeFunctionReference<"mutation", { id: string }>("timerProbe.fixture:purge");

test("a stay-put after timer repeats, a refused one is spent and recorded even with history off", async () => {
  const t = convexTest(probeSchema, modules);
  const { id } = await t.mutation(probeCreate, {});
  // Advance separately: periodic timers deliberately never finishAll.
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(1_000);
    await t.finishInProgressScheduledFunctions();
  }
  const row = await t.run((ctx) => ctx.db.query("counters").unique());
  expect(row!.state).toEqual({ kind: "running", ticks: 3 });
  expect(await t.run((ctx) => ctx.db.query("machineHistory").collect())).toMatchObject([
    { kind: "refused", event: "REFUSED", reasons: ["Deliberately refused."] },
  ]);
  expect(await t.run((ctx) => ctx.db.query("machineTimers").collect())).toMatchObject([{ event: "TICK", dueAt: Date.now() + 1_000 }]);
  await t.mutation(probePurge, { id });
});

test("staying in the state preserves existing after timers and leaves refused timers spent", async () => {
  const t = convexTest(probeSchema, modules);
  const { id } = await t.mutation(probeCreate, {});
  vi.advanceTimersByTime(2_000);
  await t.finishInProgressScheduledFunctions();
  expect(await t.run((ctx) => ctx.db.query("machineHistory").collect())).toMatchObject([{ kind: "refused" }]);
  vi.advanceTimersByTime(500);
  await t.mutation(probeKeep, { id });
  const timers = await t.run((ctx) => ctx.db.query("machineTimers").collect());
  expect(timers.map((timer) => [timer.event, timer.dueAt - Date.now()]).sort()).toEqual([["TICK", 500]]);
  await t.mutation(probePurge, { id });
});

test("timer expiry ignores a refusing fulfillment, while manual cancellation rolls back", async () => {
  const s = await orderSetup();
  // A divergent row, like an old import: fulfillment already finished.
  await s.t.run((ctx) => ctx.db.patch("orders", s.id, { fulfillmentState: { kind: "cancelled", cancelledAt: Date.now() } }));
  expect(await errorOf(s.ana.mutation(api.order.orders.cancel, { orderId: s.id }))).toMatchObject({ code: "LINK_REFUSED" });
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  await advance(s.t, WINDOW_MS + 1_000);
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 5 });
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({ paymentState: { kind: "voided", reason: "unpaid" } });
  expect((await historyOf(s.t, "payment", s.id)).at(-1)).toMatchObject({ kind: "ignored", event: "NEVER_PAID" });
});

test("inspect validates supplied payloads rather than handing malformed data to guards", async () => {
  const s = await orderSetup();
  expect(
    await errorOf(
      s.t.withIdentity({ subject: "wes", roles: ["warehouse"] }).run((ctx) => fulfillment.inspect(ctx, s.id, [{ type: "SHIP" } as never])),
    ),
  ).toMatchObject({ code: "INVALID_EVENT" });
});

test("definition checks require refusal policies and prohibit links or creates at birth", () => {
  // Cast only at this plain-JavaScript boundary to exercise runtime diagnostics.
  const unchecked = defineMachine as unknown as (schema: unknown, rules: unknown, implementation: unknown) => unknown;
  const rules = {
    name: "bad",
    table: "counters",
    events: { server: { CREATE: {}, SEND: {} } },
    states: {
      start: { on: { CREATE: { to: "running", effect: "start" } } },
      running: { on: { SEND: { sends: [{ machine: "other", event: "PING" }] } } },
      done: {},
    },
  };
  const implementation = { effects: { start: async () => ({ kind: "running", ticks: 0 }) }, links: { "other.PING": () => [] } };
  expect(() => unchecked(probeSchema, rules, implementation)).toThrow("onRefused");
  for (const addition of [{ sends: [{ machine: "other", event: "PING", onRefused: "ignore" }] }, { creates: { machine: "other", event: "CREATE" } }])
    expect(() =>
      unchecked(
        probeSchema,
        {
          ...rules,
          states: { ...rules.states, start: { on: { CREATE: { to: "running", effect: "start", ...addition } } } },
        },
        implementation,
      ),
    ).toThrow(/can't send|can't create/);
});

test("the catalog accepts rollback below an isolated timer receiver", () => {
  const state = v.union(v.object({ kind: v.literal("running") }), v.object({ kind: v.literal("done") }));
  const schema = defineSchema({ ...machineTables, sources: defineTable({ state }), receivers: defineTable({ state }) });
  const source = defineMachine(
    schema,
    {
      name: "source",
      table: "sources",
      events: { server: { CREATE: {} }, receiver: { BACK: {} } },
      states: {
        start: { on: { CREATE: { to: "running" } } },
        running: {
          timers: { TICK: { after: 1_000 } },
          on: {
            TICK: { sends: [{ machine: "receiver", event: "HOP", onRefused: "ignore" }] },
            BACK: {},
          },
        },
        done: {},
      },
    },
    { links: { "receiver.HOP": () => [] } },
  );
  const receiver = defineMachine(
    schema,
    {
      name: "receiver",
      table: "receivers",
      events: { server: { CREATE: {} }, source: { HOP: {} } },
      states: {
        start: { on: { CREATE: { to: "running" } } },
        running: { on: { HOP: { sends: [{ machine: "source", event: "BACK", onRefused: "rollback" }] } } },
        done: {},
      },
    },
    { links: { "source.BACK": () => [] } },
  );
  expect(() =>
    defineMachines(schema, [source, receiver], {
      mutation: mutationGeneric,
      internalMutation: internalMutationGeneric,
      deliver: probeFire as unknown as import("convex/server").FunctionReference<"mutation", "internal">,
    }),
  ).not.toThrow();
});

test("server start events also require the internal brand", async () => {
  const t = convexTest(probeSchema, modules);
  const publicCreate = makeFunctionReference<"mutation", {}>("timerProbe.fixture:publicCreate");
  expect(await errorOf(t.mutation(publicCreate, {}))).toMatchObject({ code: "INTERNAL_ONLY" });
  expect(await t.run((ctx) => ctx.db.query("counters").collect())).toEqual([]);
  const { id } = await t.mutation(probeCreate, {});
  await t.mutation(probePurge, { id });
});
