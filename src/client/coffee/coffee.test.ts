/// <reference types="vite/client" />
import { componentsGeneric, defineSchema, defineTable, makeFunctionReference } from "convex/server";
import { v, type GenericId } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ComponentApi } from "../../component/_generated/component.js";
import { advanceTime, listHistoryOf, leapTime, runLoopOnce, register, listWorkerJobs } from "../../test.js";
import { defineMachine, defineMachines, timerLimits, TIMER_WORKER } from "../machine.js";
import { modules } from "../setup.test.js";
import { grinder, CHECK_EVERY_MS, COUNT_EVERY_MS, jug, machines, relay, RELAY_MS, REST_MS, STEAM_MS, till } from "./machines.fixture.js";
import { BREW_MS, COLLECT_WITHIN_MS, order, START_WITHIN_MS } from "./order.fixture.js";
import schema from "./schema.fixture.js";

// Deadline timers, on a coffee shop (./order.fixture.ts, ./machines.fixture.ts):
// each timer is a field in its state, and the component's one Batch Worker loop delivers the
// rows whose deadline has passed.

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const components = componentsGeneric() as unknown as { stateMachines: ComponentApi };
function initCoffeeTest() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}
type T = ReturnType<typeof initCoffeeTest>;
type Ctx = Parameters<Parameters<T["run"]>[0]>[0];
type Failure = { machine: string; subject: string; state: string; event: string; dueAt: number; error: string; attempts: number; retryAt: number };
const failing = (t: T) => t.query(makeFunctionReference<"query", Record<string, never>, Failure[]>("coffee/machines.fixture:listFailingTimers"), {});
const retryFailingTimers = makeFunctionReference<"mutation", { machine?: string; state?: string; event?: string }, number>("coffee/machines.fixture:retryFailingTimers");
const wakeTimerLoop = (t: T) => t.mutation(makeFunctionReference<"mutation", Record<string, never>, null>("coffee/machines.fixture:wakeTimerLoop"), {});

async function created<Id>(result: Promise<{ id: Id }>) {
  return (await result).id;
}
const place = (t: T, customer = "ana") => created(t.run((ctx) => order.create(ctx, { customer }, { type: "PLACE" })));
const send = (t: T, id: GenericId<"orders">, event: Parameters<typeof order.send>[2]) => t.run((ctx) => order.send(ctx, id, event));
const orderState = (t: T, id: GenericId<"orders">) => t.run(async (ctx) => (await ctx.db.get("orders", id))!.state);
const states = (t: T) => t.run(async (ctx) => (await ctx.db.query("orders").collect()).map((row) => row.state));
const kinds = async (t: T) => (await states(t)).map((state) => state.kind).reduce<Record<string, number>>((all, kind) => ({ ...all, [kind]: (all[kind] ?? 0) + 1 }), {});
const setBug = (t: T, name: string, broken: boolean) =>
  t.run(async (ctx) => {
    const bug = (await ctx.db.query("bugs").collect()).find((row) => row.name === name);
    if (bug) await ctx.db.patch("bugs", bug._id, { broken });
    else await ctx.db.insert("bugs", { name, broken });
  });
// Orders in brewing, all due at once: placed, given their shots, and started in one mutation.
const brewing = (t: T, count: number, shots: number, customer = "ana") =>
  t.run(async (ctx) => {
    const ids: GenericId<"orders">[] = [];
    for (let index = 0; index < count; index++) {
      const id = await created(order.create(ctx, { customer: `${customer}${index}` }, { type: "PLACE" }));
      for (let shot = 1; shot < shots; shot++) await order.send(ctx, id, { type: "ADD_SHOT" });
      await order.send(ctx, id, { type: "START", barista: "sam" });
      ids.push(id);
    }
    return ids;
  });

// The scheduled functions that ran, by name: the app's own, and the Batch Worker's (its loop and monitor).
async function counts(t: T) {
  type Job = { name: string; state: { kind: string } };
  const ran = (jobs: Job[], into: Record<string, number>) => {
    for (const job of jobs) if (job.state.kind === "success" || job.state.kind === "failed") into[job.name] = (into[job.name] ?? 0) + 1;
    return into;
  };
  const inComponent = (t as unknown as { runInComponent<R>(path: string, fn: (ctx: Ctx) => Promise<R>): Promise<R> }).runInComponent;
  const app = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()) as Job[]);
  const worker = await inComponent("stateMachines/batchWorker", async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()) as Job[]);
  return ran(worker, ran(app, {}));
}
const pendingJobs = async (t: T) => {
  const inComponent = (t as unknown as { runInComponent<R>(path: string, fn: (ctx: Ctx) => Promise<R>): Promise<R> }).runInComponent;
  const app = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((job) => job.state.kind === "pending").map((job) => job.name));
  const worker = await inComponent("stateMachines/batchWorker", async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((job) => job.state.kind === "pending").map((job) => job.name),
  );
  return { app, worker };
};

const inComponent = <R>(t: T, fn: (ctx: Ctx) => Promise<R>) =>
  (t as unknown as { runInComponent(path: string, fn: (ctx: Ctx) => Promise<R>): Promise<R> }).runInComponent("stateMachines/batchWorker", fn);
// Whether the worker was ever registered.
const registered = (t: T) => inComponent(t, async (ctx) => (await ctx.db.query("workers" as never).collect()).length > 0);
// Orders brewing since before the BREWED timer existed (no brewedBy), and a "migration" that writes their deadlines with the raw db.
const seedBrewing = (t: T, customers: string[]) =>
  t.run(async (ctx) => {
    const ids: GenericId<"orders">[] = [];
    for (const customer of customers) ids.push(await ctx.db.insert("orders", { customer, state: { kind: "brewing", shots: 2, barista: "sam" } } as never));
    return ids;
  });
const migrate = (t: T, ids: GenericId<"orders">[], dues: number[]) =>
  t.run(async (ctx) => {
    for (const [index, id] of ids.entries()) {
      const row = (await ctx.db.get("orders", id))!;
      await ctx.db.patch("orders", id, { state: { ...row.state, brewedBy: dues[index] } as never });
    }
  });

describe("an order's timers", () => {
  test("nobody starts it: the worker refunds it two minutes after it's placed", async () => {
    const t = initCoffeeTest();
    const placedAt = Date.now();
    const id = await place(t);
    // The library filled startBy from `after`: the effect returned none.
    expect(await orderState(t, id)).toEqual({ kind: "waiting", shots: 1, startBy: placedAt + START_WITHIN_MS });
    const asked = await t.run((ctx) => order.inspect(ctx, id));
    expect(asked?.timers).toEqual([{ event: "NOBODY_STARTED", dueAt: placedAt + START_WITHIN_MS }]);
    await advanceTime(t, START_WITHIN_MS - 1_000);
    expect((await orderState(t, id)).kind).toBe("waiting");
    await advanceTime(t, 1_000);
    expect(await orderState(t, id)).toEqual({ kind: "refunded", reason: "Nobody started it." });
    expect((await listHistoryOf(t, components.stateMachines, "order", id)).map(({ event, to, by, at }) => [event, to, by, at - placedAt])).toEqual([
      ["PLACE", "waiting", "customer", 0],
      ["NOBODY_STARTED", "refunded", "timer", START_WITHIN_MS],
    ]);
    console.log("COUNT nobody-starts", JSON.stringify(await counts(t)));
  });

  test("started at one minute: nothing fires at two, and it's ready three minutes after it started", async () => {
    const t = initCoffeeTest();
    const id = await place(t);
    await advanceTime(t, 60_000);
    const startedAt = Date.now();
    await send(t, id, { type: "START", barista: "sam" });
    expect(await orderState(t, id)).toEqual({ kind: "brewing", shots: 1, barista: "sam", brewedBy: startedAt + BREW_MS });
    await advanceTime(t, 60_000);
    expect((await orderState(t, id)).kind).toBe("brewing");
    await advanceTime(t, BREW_MS - 60_000 - 1_000);
    expect((await orderState(t, id)).kind).toBe("brewing");
    await advanceTime(t, 1_000);
    expect(await orderState(t, id)).toEqual({ kind: "ready", readyAt: startedAt + BREW_MS, collectBy: startedAt + BREW_MS + COLLECT_WITHIN_MS });
    expect((await listHistoryOf(t, components.stateMachines, "order", id)).map(({ event, by }) => [event, by])).toEqual([
      ["PLACE", "customer"],
      ["START", "barista"],
      ["BREWED", "timer"],
    ]);
    console.log("COUNT started-at-one-minute", JSON.stringify(await counts(t)));
  });

  test("adding a shot keeps its place: startBy doesn't move", async () => {
    const t = initCoffeeTest();
    const id = await place(t);
    const { startBy } = (await orderState(t, id)) as { startBy: number };
    await advanceTime(t, 30_000);
    for (let shot = 0; shot < 3; shot++) expect(await send(t, id, { type: "ADD_SHOT" })).toMatchObject({ from: "waiting", to: "waiting" });
    expect(await t.run((ctx) => order.trySend(ctx, id, { type: "ADD_SHOT" }))).toEqual({ status: "rejected", code: "GUARD_BLOCKED", reasons: ["That's already four shots."] });
    await expect(send(t, id, { type: "ADD_SHOT" })).rejects.toMatchObject({ data: { code: "GUARD_BLOCKED", message: "That's already four shots.", reasons: ["That's already four shots."] } });
    expect(await orderState(t, id)).toEqual({ kind: "waiting", shots: 4, startBy });
    await advanceTime(t, startBy - Date.now());
    expect((await orderState(t, id)).kind).toBe("refunded");
  });

  test("leaving a state leaves nothing behind: no job for the row, only the worker's own", async () => {
    const t = initCoffeeTest();
    const id = await place(t);
    await send(t, id, { type: "START", barista: "sam" });
    await advanceTime(t, BREW_MS);
    expect((await orderState(t, id)).kind).toBe("ready");
    await send(t, id, { type: "COLLECT" });
    expect(await orderState(t, id)).toEqual({ kind: "collected", collectedAt: Date.now() });
    // The row has no timer field, the app has never scheduled anything, and the worker has its next run and its monitor.
    expect(Object.keys(await t.run(async (ctx) => (await ctx.db.get("orders", id))!))).toEqual(["_creationTime", "_id", "customer", "state"]);
    const pending = await pendingJobs(t);
    expect(pending.app).toEqual([]);
    expect(pending.worker.sort()).toEqual(["loop:loop", "monitor:monitor"]);
    expect(await t.run(async (ctx) => await ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
    // And it stays collected past every deadline it ever had.
    await advanceTime(t, COLLECT_WITHIN_MS);
    expect((await orderState(t, id)).kind).toBe("collected");
  });
});

describe("the loop's sleep", () => {
  test("with no deadline anywhere the loop is fully asleep: nothing is scheduled, and a day passes with nothing run", async () => {
    const t = initCoffeeTest();
    const id = await place(t);
    await send(t, id, { type: "START", barista: "sam" });
    await advanceTime(t, BREW_MS);
    await send(t, id, { type: "COLLECT" });
    // Asleep until the collectBy it had while ready: it wakes once, finds nothing due, and stops.
    expect((await listWorkerJobs(t)).map((job) => job.name).sort()).toEqual(["loop:loop", "monitor:monitor"]);
    await advanceTime(t, COLLECT_WITHIN_MS);
    expect(await listWorkerJobs(t)).toEqual([]);
    const before = await counts(t);
    await leapTime(t, 24 * 3_600_000);
    expect(await counts(t)).toEqual(before);
    expect(await listWorkerJobs(t)).toEqual([]);
  });

  test("a deadline more than a minute away, set while the loop sleeps until a later one, fires on time", async () => {
    const t = initCoffeeTest();
    const open = (name: string, countBy: number) => created(t.run((ctx) => till.create(ctx, { name }, { type: "OPEN", countBy })));
    const late = Date.now() + 600_000;
    await open("late", late);
    await advanceTime(t, 60_000);
    expect((await listWorkerJobs(t)).find((job) => job.name === "loop:loop")?.at).toBe(late);
    const countBy = Date.now() + 180_000;
    const soon = await open("soon", countBy);
    await advanceTime(t, 180_000 - 1_000);
    expect(await t.run(async (ctx) => (await ctx.db.get("tills", soon))!.state)).toEqual({ kind: "open", counts: 0, countBy });
    await advanceTime(t, 1_000);
    expect(await t.run(async (ctx) => (await ctx.db.get("tills", soon))!.state)).toEqual({ kind: "open", counts: 1, countBy: countBy + COUNT_EVERY_MS });
    expect((await listHistoryOf(t, components.stateMachines, "till", soon)).find((fact) => fact.event === "COUNT")?.at).toBe(countBy);
  });

  test("a deadline below zero, or -0, is long past: it fires at once", async () => {
    const t = initCoffeeTest();
    const below = await created(t.run((ctx) => till.create(ctx, { name: "below" }, { type: "OPEN", countBy: -1_000 })));
    const negativeZero = await created(t.run((ctx) => till.create(ctx, { name: "negativeZero" }, { type: "OPEN", countBy: -0 })));
    await advanceTime(t, 0);
    for (const id of [below, negativeZero]) {
      expect(await t.run(async (ctx) => (await ctx.db.get("tills", id))!.state)).toEqual({ kind: "open", counts: 1, countBy: Date.now() + COUNT_EVERY_MS });
      expect(Math.floor((await listHistoryOf(t, components.stateMachines, "till", id)).find((fact) => fact.event === "COUNT")!.at)).toBe(Date.now());
    }
  });

  test("a deadline far off, or a nonsense one, is never handed to the scheduler: the loop sleeps at most a week, and other timers still fire", async () => {
    const t = initCoffeeTest();
    const never = await created(t.run((ctx) => till.create(ctx, { name: "never" }, { type: "OPEN", countBy: Number.MAX_SAFE_INTEGER })));
    await advanceTime(t, 1_000);
    expect((await listWorkerJobs(t)).find((job) => job.name === "loop:loop")?.at).toBe(Date.now() - 1_000 + timerLimits.maxSleepMs);
    const id = await place(t);
    await advanceTime(t, START_WITHIN_MS);
    expect(await orderState(t, id)).toEqual({ kind: "refunded", reason: "Nobody started it." });
    expect(await failing(t)).toEqual([]);
    expect(await t.run(async (ctx) => (await ctx.db.get("tills", never))!.state)).toEqual({ kind: "open", counts: 0, countBy: Number.MAX_SAFE_INTEGER });
    // A week on, the loop wakes, finds nothing due, and sleeps another week.
    const woke = (await listWorkerJobs(t)).find((job) => job.name === "loop:loop")!.at;
    await leapTime(t, woke - Date.now());
    expect((await listWorkerJobs(t)).find((job) => job.name === "loop:loop")?.at).toBe(woke + timerLimits.maxSleepMs);
    expect(await t.run(async (ctx) => (await ctx.db.get("tills", never))!.state)).toMatchObject({ kind: "open", counts: 0 });
  });
});

describe("deadlines written without the library", () => {
  test("a migration's deadlines wait while nothing wakes the loop, and after wakeTimerLoop the past ones go at once, the later ones on time", async () => {
    const t = initCoffeeTest();
    // An order that went nowhere: the worker is registered, and fully asleep once its deadline has passed unused.
    const cancelled = await place(t, "fay");
    await send(t, cancelled, { type: "CANCEL" });
    const old = await seedBrewing(t, ["bo", "cy", "di", "ed"]);
    await advanceTime(t, START_WITHIN_MS);
    expect(await listWorkerJobs(t)).toEqual([]);
    // The migration, after the deploy that adds the timer: two overdue, one due in 15 minutes, one in 20.
    const migratedAt = Date.now();
    const dues = [migratedAt - 600_000, migratedAt - 1_000, migratedAt + 900_000, migratedAt + 1_200_000];
    await migrate(t, old, dues);
    // Nothing tells the loop: ten minutes on, even the overdue ones wait.
    await leapTime(t, 600_000);
    expect(await kinds(t)).toEqual({ refunded: 1, brewing: 4 });
    await wakeTimerLoop(t);
    await advanceTime(t, 0);
    expect((await orderState(t, old[0])).kind).toBe("ready");
    expect((await orderState(t, old[1])).kind).toBe("ready");
    expect(await orderState(t, old[2])).toMatchObject({ kind: "brewing", brewedBy: dues[2] });
    // The later ones fire at their deadline.
    await advanceTime(t, dues[2] - Date.now() - 1_000);
    expect((await orderState(t, old[2])).kind).toBe("brewing");
    await advanceTime(t, 1_000);
    expect(await orderState(t, old[2])).toEqual({ kind: "ready", readyAt: dues[2], collectBy: dues[2] + COLLECT_WITHIN_MS });
    await advanceTime(t, dues[3] - Date.now());
    expect(await orderState(t, old[3])).toMatchObject({ kind: "ready", readyAt: dues[3] });
    console.log("COUNT migration", JSON.stringify(await counts(t)));
  });

  test("wakeTimerLoop registers a worker no step ever did, and the loop delivers a migration's deadlines", async () => {
    const t = initCoffeeTest();
    const old = await seedBrewing(t, ["bo", "cy"]);
    const dues = [Date.now() - 1_000, Date.now() + 90_000];
    await migrate(t, old, dues);
    await leapTime(t, 600_000);
    expect(await registered(t)).toBe(false);
    expect(await kinds(t)).toEqual({ brewing: 2 });
    await wakeTimerLoop(t);
    expect(await registered(t)).toBe(true);
    await advanceTime(t, 0);
    expect((await orderState(t, old[0])).kind).toBe("ready");
    // Overdue by then: it went in the same run.
    expect((await orderState(t, old[1])).kind).toBe("ready");
    expect((await listHistoryOf(t, components.stateMachines, "order", old[0])).map(({ event, by }) => [event, by])).toEqual([["BREWED", "timer"]]);
  });

  test("a library step that sets a deadline wakes the loop, which picks up a migration's deadlines too", async () => {
    const t = initCoffeeTest();
    const old = await seedBrewing(t, ["bo", "cy"]);
    await migrate(t, old, [Date.now() - 1_000, Date.now() - 2_000]);
    await advanceTime(t, 60_000);
    expect(await kinds(t)).toEqual({ brewing: 2 });
    await place(t, "fay");
    await advanceTime(t, 0);
    expect(await kinds(t)).toEqual({ ready: 2, waiting: 1 });
  });
});

describe("the order of delivery", () => {
  test("the most overdue go first across all timers: a backlog on one doesn't hold up an older deadline on another", async () => {
    const t = initCoffeeTest();
    const now = Date.now();
    // Thirty orders overdue on the first timer the loop scans, and a till overdue for longer on a later one.
    const till = await t.run(async (ctx) => {
      for (let index = 0; index < 30; index++) await ctx.db.insert("orders", { customer: `c${index}`, state: { kind: "waiting", shots: 1, startBy: now - 1_000 - index } });
      return await ctx.db.insert("tills", { name: "old", state: { kind: "open", counts: 0, countBy: now - 60_000 } });
    });
    await wakeTimerLoop(t);
    await runLoopOnce(t);
    expect(await t.run(async (ctx) => (await ctx.db.get("tills", till))!.state)).toMatchObject({ kind: "open", counts: 1 });
    expect(await kinds(t)).toEqual({ refunded: timerLimits.batch - 1, waiting: 30 - timerLimits.batch + 1 });
    // The oldest orders went: the ones due last are still waiting.
    const waiting = (await t.run(async (ctx) => await ctx.db.query("orders").collect())).filter((row) => row.state.kind === "waiting").map((row) => row.customer);
    expect(waiting.sort()).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
  });
});

describe("timers that repeat, and ones that fail", () => {
  test("a timer with `after` on a state that stays put re-arms itself", async () => {
    const t = initCoffeeTest();
    // An order first, so the worker is asleep until its deadline when the grinder comes on: switching on pings it awake.
    await place(t);
    await advanceTime(t, 10_000);
    const onAt = Date.now();
    const id = await created(t.run((ctx) => grinder.create(ctx, { name: "Mazzer" }, { type: "SWITCH_ON" })));
    const state = () => t.run(async (ctx) => (await ctx.db.get("grinders", id))!.state);
    expect(await state()).toEqual({ kind: "on", checks: 0, checkBy: onAt + CHECK_EVERY_MS });
    await advanceTime(t, CHECK_EVERY_MS);
    expect(await state()).toEqual({ kind: "on", checks: 1, checkBy: onAt + 2 * CHECK_EVERY_MS });
    await advanceTime(t, 2 * CHECK_EVERY_MS);
    expect(await state()).toEqual({ kind: "on", checks: 3, checkBy: onAt + 4 * CHECK_EVERY_MS });
    await t.run((ctx) => grinder.send(ctx, id, { type: "SWITCH_OFF" }));
    await advanceTime(t, 3 * CHECK_EVERY_MS);
    expect(await state()).toEqual({ kind: "off" });
    expect((await listHistoryOf(t, components.stateMachines, "grinder", id)).map(({ event }) => event)).toEqual(["SWITCH_ON", "CHECK", "CHECK", "CHECK", "SWITCH_OFF"]);
  });

  test("a step that leaves its deadline in the past is a failure: the row is unchanged, and the rest of the batch is delivered", async () => {
    const t = initCoffeeTest();
    const countBy = Date.now() + 90_000;
    const open = (name: string) => created(t.run((ctx) => till.create(ctx, { name }, { type: "OPEN", countBy })));
    const [jammed, good] = [await open("jammed"), await open("good")];
    const state = (id: GenericId<"tills">) => t.run(async (ctx) => (await ctx.db.get("tills", id))!.state);
    await advanceTime(t, 90_000);
    expect(await state(good)).toEqual({ kind: "open", counts: 1, countBy: countBy + COUNT_EVERY_MS });
    expect(await state(jammed)).toEqual({ kind: "open", counts: 0, countBy });
    expect(await failing(t)).toEqual([
      {
        ...{ machine: "till", subject: jammed, state: "open", event: "COUNT", dueAt: countBy, attempts: 1, retryAt: countBy + 60_000 },
        error: "till's COUNT timer fired, and the row is still open with countBy in the past: its step must set a later countBy, or leave open.",
      },
    ]);
    // Its history has only the opening: the failed step was undone.
    expect((await listHistoryOf(t, components.stateMachines, "till", jammed)).map(({ event }) => event)).toEqual(["OPEN"]);
    // inspect still shows it, overdue.
    expect((await t.run((ctx) => till.inspect(ctx, jammed)))?.timers).toEqual([{ event: "COUNT", dueAt: countBy }]);
    // Closed, it has no deadline: its failure is stale, and the loop clears it when it next wakes, for that retry.
    await t.run((ctx) => till.send(ctx, jammed, { type: "CLOSE" }));
    await advanceTime(t, 60_000);
    expect(await failing(t)).toEqual([]);
    expect(await state(jammed)).toEqual({ kind: "closed" });
  });

  test("an effect that throws is recorded, retried after a backoff, and heals once the bug is fixed", async () => {
    const t = initCoffeeTest();
    await setBug(t, "frother", true);
    const [big] = await brewing(t, 1, 4, "big");
    const small = await brewing(t, 2, 1, "small");
    const { brewedBy } = (await orderState(t, big)) as { brewedBy: number };
    await advanceTime(t, BREW_MS);
    for (const id of small) expect((await orderState(t, id)).kind).toBe("ready");
    expect(await orderState(t, big)).toEqual({ kind: "brewing", shots: 4, barista: "sam", brewedBy });
    const first = await failing(t);
    expect(first).toEqual([{ machine: "order", subject: big, state: "brewing", event: "BREWED", dueAt: brewedBy, error: "The frother jammed on a four-shot order.", attempts: 1, retryAt: brewedBy + 60_000 }]);
    // A minute later it's tried again, and fails again: the next try is five minutes after that.
    await advanceTime(t, 60_000);
    expect(await failing(t)).toMatchObject([{ attempts: 2, retryAt: brewedBy + 60_000 + 300_000 }]);
    expect((await orderState(t, big)).kind).toBe("brewing");
    // The fix deploys. The row heals at its next try, on its own.
    await setBug(t, "frother", false);
    await advanceTime(t, 300_000 - 1_000);
    expect((await orderState(t, big)).kind).toBe("brewing");
    await advanceTime(t, 1_000);
    expect(await orderState(t, big)).toEqual({ kind: "ready", readyAt: brewedBy + 360_000, collectBy: brewedBy + 360_000 + COLLECT_WITHIN_MS });
    expect(await failing(t)).toEqual([]);
  });

  test(`once ${timerLimits.failingCap} rows fail on one timer, it isn't scanned until retryFailingTimers`, async () => {
    const t = initCoffeeTest();
    await setBug(t, "frother", true);
    const big = await brewing(t, timerLimits.failingCap + 5, 4, "big");
    const [small] = await brewing(t, 1, 1, "small");
    await advanceTime(t, BREW_MS);
    expect(await failing(t)).toHaveLength(timerLimits.failingCap);
    // The timer is paused: the five big orders never tried, and the small one behind them, wait.
    expect(await kinds(t)).toEqual({ brewing: big.length + 1 });
    expect((await orderState(t, small)).kind).toBe("brewing");
    // Past the first retry: still paused, nothing tried again.
    await advanceTime(t, 120_000);
    expect((await failing(t)).every((failure) => failure.attempts === 1)).toBe(true);
    expect(await kinds(t)).toEqual({ brewing: big.length + 1 });
    // Fixed, and retried: every row goes through.
    await setBug(t, "frother", false);
    expect(await t.mutation(retryFailingTimers, { machine: "order", state: "waiting" })).toBe(0);
    expect(await t.mutation(retryFailingTimers, { machine: "order", state: "brewing", event: "BREWED" })).toBe(timerLimits.failingCap);
    await advanceTime(t, 1_000);
    expect(await kinds(t)).toEqual({ ready: big.length + 1 });
    expect(await failing(t)).toEqual([]);
  });
});

describe("one event, a timer in two states", () => {
  test(`a failure in one state doesn't pause or delay the other's, even at ${timerLimits.failingCap} rows, and listFailingTimers names the state`, async () => {
    const t = initCoffeeTest();
    const steam = (name: string) => t.run((ctx) => jug.create(ctx, { name }, { type: "STEAM" }));
    const state = (id: GenericId<"jugs">) => t.run(async (ctx) => (await ctx.db.get("jugs", id))!.state);
    const warm = await created(steam("warm"));
    await advanceTime(t, STEAM_MS);
    const restedBy = Date.now() + REST_MS;
    expect(await state(warm)).toEqual({ kind: "resting", doneBy: restedBy });
    // The thermometer sticks, and a whole run of jugs fail as they finish steaming: DONE in steaming is paused.
    await setBug(t, "thermometer", true);
    const stuck = await t.run(async (ctx) => {
      const ids: GenericId<"jugs">[] = [];
      for (let index = 0; index < timerLimits.failingCap; index++) ids.push(await created(jug.create(ctx, { name: `jug${index}` }, { type: "STEAM" })));
      return ids;
    });
    await advanceTime(t, STEAM_MS);
    const failures = await failing(t);
    expect(failures).toHaveLength(timerLimits.failingCap);
    expect(failures[0]).toMatchObject({ machine: "jug", state: "steaming", event: "DONE", error: "The thermometer is stuck.", attempts: 1 });
    // DONE in resting is its own timer: it fires on time.
    await advanceTime(t, restedBy - Date.now() - 1_000);
    expect((await state(warm)).kind).toBe("resting");
    await advanceTime(t, 1_000);
    expect(await state(warm)).toEqual({ kind: "cold" });
    expect((await listHistoryOf(t, components.stateMachines, "jug", warm)).find((fact) => fact.to === "cold")?.at).toBe(restedBy);
    expect((await state(stuck[0])).kind).toBe("steaming");
    expect(await t.mutation(retryFailingTimers, { machine: "jug", state: "resting" })).toBe(0);
    expect(await t.mutation(retryFailingTimers, { machine: "jug", state: "steaming", event: "DONE" })).toBe(timerLimits.failingCap);
  });
});

describe("many at once", () => {
  test("300 orders due in the same instant are all delivered", async () => {
    const t = initCoffeeTest();
    await t.run(async (ctx) => {
      for (let index = 0; index < 300; index++) await order.create(ctx, { customer: `c${index}` }, { type: "PLACE" });
    });
    const before = await counts(t);
    await advanceTime(t, START_WITHIN_MS - 1_000);
    expect(await kinds(t)).toEqual({ waiting: 300 });
    const waited = await counts(t);
    // `advanceTime` runs three rounds of scheduled functions at each instant, and the loop delivers one batch a round, all at
    // the deadline on the fake clock: a little longer lets it drain.
    await advanceTime(t, 1_000);
    expect((await kinds(t)).refunded).toBeGreaterThan(0);
    await advanceTime(t, 1_000);
    expect(await kinds(t)).toEqual({ refunded: 300 });
    const after = await counts(t);
    const burst = Object.fromEntries(Object.entries(after).map(([name, count]) => [name, count - (waited[name] ?? 0)]));
    console.log("COUNT burst-300 placing", JSON.stringify(before));
    console.log("COUNT burst-300 waiting-2-min", JSON.stringify(waited));
    console.log("COUNT burst-300 delivering", JSON.stringify(burst), "loop runs per 100 timers:", ((burst["loop:loop"] ?? 0) / 3).toFixed(1));
    console.log("COUNT burst-300 total", JSON.stringify(after));
  });
});

describe("timers under links", () => {
  // Batch Worker logs every ping at DEBUG: "[ping] ... no-op" while its loop runs, "[wake] ..." while it sleeps.
  const pings = (debug: { mock: { calls: unknown[][] } }) => debug.mock.calls.filter(([line]) => typeof line === "string" && /^\[(ping|wake)\]/.test(line)).length;
  const relayKind = (t: T, id: GenericId<"relays">) => t.run(async (ctx) => (await ctx.db.get("relays", id))!.state.kind);
  // A head relay, armed, and four more joined behind it: the 4th hop, the deepest a link goes, arms the last.
  const chain = (t: T) =>
    t.run(async (ctx) => {
      let next: GenericId<"relays"> | undefined;
      for (let index = 4; index >= 1; index--) next = await created(relay.create(ctx, { name: `r${index}`, ...(next ? { next } : {}) }, { type: "JOIN" }));
      const tail = (await ctx.db.query("relays").collect()).find((row) => row.name === "r4")!._id;
      return { head: await created(relay.create(ctx, { name: "r0", next: next! }, { type: "ARM" })), tail };
    });
  let debug: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv("LOG_LEVEL", "DEBUG");
    debug = vi.spyOn(console, "debug").mockImplementation(() => {});
  });
  afterEach(() => {
    debug.mockRestore();
    vi.unstubAllEnvs();
  });

  test("a deadline set four links below a timer's delivery fires on time, and nothing under the delivery pings the loop", async () => {
    const t = initCoffeeTest();
    const { head, tail } = await chain(t);
    await runLoopOnce(t);
    debug.mockClear();
    await advanceTime(t, RELAY_MS);
    expect(await relayKind(t, head)).toBe("fired");
    expect(await relayKind(t, tail)).toBe("armed");
    expect(pings(debug)).toBe(0);
    // The loop found the tail's deadline by looking again, and delivers it at its deadline, not before.
    await advanceTime(t, RELAY_MS - 100);
    expect(await relayKind(t, tail)).toBe("armed");
    await advanceTime(t, 100);
    expect(await relayKind(t, tail)).toBe("fired");
    expect(pings(debug)).toBe(0);
  });

  test("the same chain started by a caller pings once, from its deepest hop, and the tail fires on time", async () => {
    const t = initCoffeeTest();
    const { head, tail } = await chain(t);
    await runLoopOnce(t);
    debug.mockClear();
    await t.run((ctx) => relay.send(ctx, head, { type: "PUSH" }));
    expect(await relayKind(t, tail)).toBe("armed");
    expect(pings(debug)).toBe(1);
    await advanceTime(t, RELAY_MS - 100);
    expect(await relayKind(t, tail)).toBe("armed");
    await advanceTime(t, 100);
    expect(await relayKind(t, tail)).toBe("fired");
  });
});

describe("the catalog's checks", () => {
  const cup = v.union(v.object({ kind: v.literal("full"), drinkBy: v.number() }), v.object({ kind: v.literal("empty") }));
  const shop = defineSchema({
    // A timer with only `after`: no deadline for the loop to find.
    mugs: defineTable({ state: cup }),
    // A deadline with no index to find it by.
    cups: defineTable({ state: cup }),
    // An index, but a timer whose event can be refused.
    jugs: defineTable({ state: cup }).index("by_state_drinkBy", ["state.kind", "state.drinkBy"]),
  });
  const rules = (table: string, timer: object, on: object) => ({
    name: table.slice(0, -1),
    table,
    callers: { anyone: "Anyone can." },
    events: { anyone: { POUR: {}, DRINK: {} } },
    guards: { thirsty: "Nobody's thirsty." },
    states: { start: { on: { POUR: { to: "full", effect: "pour" } } }, full: { timers: { COLD: timer }, on: { DRINK: { to: "empty" }, ...on } }, empty: {} },
  });
  const code = { callers: { anyone: () => true }, guards: { thirsty: () => true }, effects: { pour: async () => ({ kind: "full", drinkBy: Date.now() + 1_000 }) } };
  const fake = makeFunctionReference("fake:fn") as never;
  const define = (catalogTimers: boolean) => {
    const mug = defineMachine(shop, rules("mugs", { after: 1_000 }, { COLD: { to: "empty" } }) as never, code as never);
    const cupMachine = defineMachine(shop, rules("cups", { at: "drinkBy" }, { COLD: { to: "empty" } }) as never, code as never);
    const jug = defineMachine(shop, rules("jugs", { at: "drinkBy", after: 1_000 }, { COLD: { to: "empty", guard: "thirsty" } }) as never, code as never);
    try {
      defineMachines(shop, [mug, cupMachine, jug], { component: fake, ...(catalogTimers ? { functions: { deliverEvent: fake, findDueTimers: fake, deliverDueTimers: fake } } : {}) });
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };

  test("a timer with only `after`, a missing index, and a timer's event that can be refused are each a problem", () => {
    const problems = define(true);
    expect(problems).toContain("mug's full has timer COLD with only `after`: each timer names the deadline field in its state that holds when it's due");
    expect(problems).toContain('cups needs an index for cup\'s COLD timer, so the loop finds the rows due: add `.index("by_state_drinkBy", ["state.kind", "state.drinkBy"])`.');
    expect(problems).toContain("jug's full takes COLD from a timer, so it always needs somewhere to go: end its choices with one that has no guard.");
    expect(problems).not.toContain("jugs needs an index");
  });

  test("without the catalog's `functions`, a catalog with timers says what to add, once for all its machines", () => {
    const problems = define(false);
    expect(problems).toContain("mug, cup, jug have timers or ignore links, which run through three of the app's functions: the stateMachines component's loop calls findDueTimers and deliverDueTimers");
    expect(problems).toContain("Pass the catalog `functions: internal.machines`");
    expect(problems).toContain("add to convex/machines.ts:\n  export const { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop, pruneHistory, deleteSubjectHistory } = machines.defineFunctions();");
    expect(problems.match(/component's loop/g)).toHaveLength(1);
    // A catalog with no timers needs neither the loop nor its component.
    const plain = defineSchema({ cups: defineTable({ state: v.union(v.object({ kind: v.literal("full") }), v.object({ kind: v.literal("empty") })) }) });
    const still = defineMachine(plain, { name: "cup", table: "cups", history: false, callers: { anyone: "" }, events: { anyone: { POUR: {}, DRINK: {} } }, states: { start: { on: { POUR: { to: "full" } } }, full: { on: { DRINK: { to: "empty" } } }, empty: {} } }, { callers: { anyone: () => true } });
    expect(() => defineMachines(plain, [still])).not.toThrow();
  });

  test("an app with no timers carries the component's Batch Worker empty: no worker, no rows, nothing scheduled", async () => {
    const plain = defineSchema({ cups: defineTable({ state: v.union(v.object({ kind: v.literal("full") }), v.object({ kind: v.literal("empty") })) }) });
    const still = defineMachine(plain, { name: "cup", table: "cups", callers: { anyone: "" }, events: { anyone: { POUR: {}, DRINK: {} } }, states: { start: { on: { POUR: { to: "full" } } }, full: { on: { DRINK: { to: "empty" } } }, empty: {} } }, { callers: { anyone: () => true } });
    defineMachines(plain, [still], { component: components.stateMachines });
    const t = convexTest(plain, modules);
    register(t);
    const id = await t.run(async (ctx) => {
      const made = await created(still.create(ctx, {}, { type: "POUR" }));
      await still.send(ctx, made, { type: "DRINK" });
      return made as string;
    });
    expect((await listHistoryOf(t, components.stateMachines, "cup", id)).map((fact) => fact.to)).toEqual(["full", "empty"]);
    const worker = await (t as unknown as { runInComponent<R>(path: string, fn: (ctx: Ctx) => Promise<R>): Promise<R> }).runInComponent("stateMachines/batchWorker", async (ctx) => ({
      workers: await ctx.db.query("workers" as never).collect(),
      workerState: await ctx.db.query("workerState" as never).collect(),
      scheduled: await ctx.db.system.query("_scheduled_functions").collect(),
    }));
    expect(worker).toEqual({ workers: [], workerState: [], scheduled: [] });
    expect(await listWorkerJobs(t)).toEqual([]);
  });

  test("the worker has one name, and the catalog reports pending deadlines from the state", async () => {
    expect(TIMER_WORKER).toBe("stateMachines:timers");
    const t = initCoffeeTest();
    const id = await place(t);
    const internal = await t.run(async (ctx) => {
      const { getInternalCtx } = await import("../../test.js");
      const inner = await getInternalCtx(machines, ctx);
      return { survey: await order.survey(inner, id) };
    });
    const { startBy } = (await orderState(t, id)) as { startBy: number };
    expect(internal.survey?.timers).toEqual([{ event: "NOBODY_STARTED", dueAt: startBy }]);
  });
});

describe("the types of a deadline the library owns", () => {
  test("entering a state whose only data is a deadline the library owns needs no effect, and an effect may leave such a deadline out", () => {
    const kettle = defineMachine(
      kettles(),
      {
        name: "kettle",
        table: "kettles",
        callers: { anyone: "Anyone can." },
        events: { anyone: { BOIL: {} } },
        states: {
          start: { on: { BOIL: { to: "boiling" } } },
          boiling: { timers: { DONE: { at: "doneBy", after: 90_000 } }, on: { DONE: { to: "off", effect: "switchOff" } } },
          off: { timers: { REBOIL: { at: "boilBy" } }, on: { REBOIL: { to: "boiling" } } },
        },
      },
      {
        callers: { anyone: () => true },
        // boilBy is this effect's to set: it has no `after`.
        effects: { switchOff: async () => ({ kind: "off", boils: 1, boilBy: Date.now() + 1_000 }) },
      },
    );
    expect(kettle.manifest.states.find((state) => state.kind === "boiling")?.timers).toEqual([{ event: "DONE", at: "doneBy", after: 90_000 }]);
  });
});

// Checked by tsc, never run: what the types refuse.
export function refusedByTypes() {
  defineMachine(
    kettles(),
    {
      name: "kettle",
      table: "kettles",
      callers: { anyone: "Anyone can." },
      events: { anyone: { BOIL: {} } },
      states: {
        start: { on: { BOIL: { to: "boiling" } } },
        boiling: { timers: { DONE: { at: "doneBy", after: 90_000 } }, on: { DONE: { to: "off", effect: "switchOff" } } },
        off: {
          timers: { REBOIL: { at: "boilBy" } },
          on: {
            REBOIL: { to: "boiling" },
          },
        },
      },
    },
    {
      callers: { anyone: () => true },
      // @ts-expect-error an effect must return a deadline its timer has no `after` for.
      effects: { switchOff: async () => ({ kind: "off", boils: 1 }) },
    },
  );
}
export function refusedByTypesToo() {
  const candles = defineSchema({ candles: defineTable({ state: v.union(v.object({ kind: v.literal("lit"), outBy: v.number() }), v.object({ kind: v.literal("out") })) }) });
  defineMachine(
    candles,
    {
      name: "candle",
      table: "candles",
      callers: { anyone: "Anyone can." },
      events: { anyone: { LIGHT: {} } },
      states: {
        start: {
          on: {
            // @ts-expect-error outBy has no `after`, so entering lit needs an effect that sets it.
            LIGHT: { to: "lit" },
          },
        },
        lit: { timers: { OUT: { at: "outBy" } }, on: { OUT: { to: "out" } } },
        out: {},
      },
    },
    { callers: { anyone: () => true } },
  );
}
function kettles() {
  return defineSchema({
    kettles: defineTable({ state: v.union(v.object({ kind: v.literal("boiling"), doneBy: v.number() }), v.object({ kind: v.literal("off"), boils: v.number(), boilBy: v.number() })) }),
  });
}
