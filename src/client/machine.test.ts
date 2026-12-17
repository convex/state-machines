import { defineSchema, defineTable, internalMutationGeneric, type DataModelFromSchemaDefinition, internalQueryGeneric, makeFunctionReference, mutationGeneric, type MutationBuilder } from "convex/server";
import { ConvexError, v, type GenericId, type ObjectType } from "convex/values";
import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { wrapDatabaseWriter } from "convex-helpers/server/rowLevelSecurity";
import { Triggers } from "convex-helpers/server/triggers";
import { validate } from "convex-helpers/validators";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { color, guest, HEARTBEAT_MS, job, kit, KIT_MS, machines, MAX_RUN_MS, part, ping, poll, power, probe, room, tester, TICK_MS } from "./fixtures/machines.fixture.js";
import * as fixture from "./fixtures/machines.fixture.js";
import schema from "./fixtures/schema.fixture.js";
import { defineMachine, defineMachines, deliverEventArgs, listMissingDescriptions, type AppCtx, type GuardCtx } from "./machine.js";
import { drawLinkedDiagram, drawStateDiagram, explainTransitions, formatDuration } from "./mermaid.js";
import { advanceTime, getInternalCtx, components, listHistoryOf, initFixtureTest, modules } from "./setup.test.js";

// The library's features, on the fixture machines (fixtures/machines.fixture.ts).

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function errorDataOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (caught) {
    return caught instanceof ConvexError ? caught.data : String(caught);
  }
}
async function codeOf(promise: Promise<unknown>) {
  const data = await errorDataOf(promise);
  return typeof data === "object" && data && "code" in data ? (data as { code: string }).code : data;
}
const thrown = (run: () => unknown) => {
  try {
    run();
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

// How Convex registered a function: "internal query", "public mutation".
const kindOf = (fn: unknown) => {
  const it = fn as { isQuery?: boolean; isMutation?: boolean; isInternal?: boolean; isPublic?: boolean };
  return `${it.isInternal ? "internal" : it.isPublic ? "public" : "?"} ${it.isQuery ? "query" : it.isMutation ? "mutation" : "?"}`;
};

type T = ReturnType<typeof initFixtureTest>;
type Ctx = Parameters<Parameters<T["run"]>[0]>[0];
type Loosely = (...args: unknown[]) => Promise<unknown>;
const internal = (ctx: Ctx) => getInternalCtx(machines, ctx);
const MIA = { subject: "mia" };
const jobState = (t: T, id: GenericId<"jobs">) => t.run(async (ctx) => (await ctx.db.get("jobs", id))!.state);
const history = (t: T, machine: string, subject: string) => listHistoryOf(t, machine, subject);
// A row's pending timers: the deadlines in its state, as survey reports them. None once the row is gone.
const timers = (t: T, machine: { survey(ctx: never, id: never): Promise<{ timers: { event: string; dueAt: number }[] } | null> }, subject: string) =>
  t.run(async (ctx) => (await machine.survey((await internal(ctx)) as never, subject as never))?.timers ?? []);
// The app's own scheduled functions: a timer schedules none.
const appJobs = (t: T) => t.run(async (ctx) => await ctx.db.system.query("_scheduled_functions").collect());
type Failure = { machine: string; subject: string; state: string; event: string; dueAt: number; error: string; attempts: number; retryAt: number };
const failing = (t: T) => t.query(makeFunctionReference<"query", Record<string, never>, Failure[]>("fixtures/machines.fixture:listFailingTimers"), {});
const retryFailingTimers = makeFunctionReference<"mutation", { machine?: string; state?: string; event?: string }, number>("fixtures/machines.fixture:retryFailingTimers");
const ledger = (t: T) => t.run(async (ctx) => (await ctx.db.query("ledger").collect()).map((row) => row.note));
async function created<R>(result: Promise<R>) {
  const done = (await result) as { status?: string; id?: unknown };
  if (done.status && done.status !== "done") throw new Error(`Not created: ${JSON.stringify(done)}`);
  return done.id as Extract<R, { id: unknown }> extends { id: infer Id } ? Id : never;
}
const startJob = async (t: T) => {
  const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
  await t.run(async (ctx) => job.send(await internal(ctx), id, { type: "START" }));
  return id;
};
// Testers, due a minute from now, whose code each test supplies through `probe`.
const makeTesters = (t: T, count: number) =>
  t.run(async (ctx) => {
    const ids = [];
    for (let index = 0; index < count; index++) ids.push(await created(tester.create(ctx, { name: `t${index}` }, { type: "MAKE", dueAt: Date.now() + 60_000 })));
    return ids;
  });
const testerState = (t: T, id: GenericId<"testers">) => t.run(async (ctx) => (await ctx.db.get("testers", id))!.state);
const poke = (t: T, id: GenericId<"testers">) => t.run((ctx) => tester.send(ctx, id, { type: "POKE" }));
// Builders an app passes the catalog when it has its own: here, Convex's generic ones, which are also the defaults.
const builders = { mutation: mutationGeneric, internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
// A tiny schema and machine, for the definition checks.
const tiny = defineSchema({
  things: defineTable({ state: v.union(v.object({ kind: v.literal("here"), lateAt: v.number() }), v.object({ kind: v.literal("gone") })) }),
});
const defineThing = (rules: object, code: object = { callers: { anyone: () => true } }) =>
  thrown(() =>
    defineMachine(tiny, { name: "thing", table: "things", callers: { anyone: "" }, events: { anyone: { MAKE: {} } }, ...rules } as never, code as never),
  );

describe("a row is born by an event", () => {
  test("a guarded start picks the first state and its data, and that state's deadline fires", async () => {
    const t = initFixtureTest();
    const asMia = t.withIdentity(MIA);
    const retryAt = Date.now() + 5_000;
    const later = await created(asMia.run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT", retryAt })));
    const now = await created(asMia.run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect(await jobState(t, later)).toEqual({ kind: "waiting", attempt: 0, retryAt });
    expect(await jobState(t, now)).toEqual({ kind: "queued" });
    await advanceTime(t, 4_900);
    expect((await jobState(t, later)).kind).toBe("waiting");
    await advanceTime(t, 200);
    expect(await jobState(t, later)).toMatchObject({ kind: "running", attempt: 1 });
    expect((await history(t, "job", later)).map(({ kind, event, from, to, by }) => [kind, event, from, to, by])).toEqual([
      ["step", "SUBMIT", "start", "waiting", "owner"],
      ["step", "RETRY", "waiting", "running", "timer"],
    ]);
  });

  test("the role's check runs on create, with the fields the row would have, and internal code doesn't skip it", async () => {
    const t = initFixtureTest();
    const refused = { status: "rejected", code: "NOT_ALLOWED", reasons: ["Only the job's owner can do that."] };
    const refusedError = { code: "NOT_ALLOWED", message: "Only the job's owner can do that.", reasons: ["Only the job's owner can do that."] };
    expect(await errorDataOf(t.withIdentity({ subject: "sam" }).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })))).toEqual(refusedError);
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.tryCreate(ctx, { owner: "mia" }, { type: "SUBMIT" }))).toEqual(refused);
    // Internal code has no identity, so it isn't Mia: it can't act as her.
    expect(await errorDataOf(t.run(async (ctx) => job.create(await internal(ctx), { owner: "mia" }, { type: "SUBMIT" })))).toEqual(refusedError);
    expect(await t.run(async (ctx) => job.tryCreate(await internal(ctx), { owner: "mia" }, { type: "SUBMIT" }))).toEqual(refused);
    expect(await t.run((ctx) => ctx.db.query("jobs").collect())).toEqual([]);
  });

  test("two machines on one row are born by one event, and each link finds its rows on the row as it is by then", async () => {
    const t = initFixtureTest();
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Desk lamp" }, { type: "INSTALL" })));
    const row = () => t.run(async (ctx) => (await ctx.db.get("lamps", lamp))!);
    expect(await row()).toMatchObject({ powerState: { kind: "off" }, colorState: { kind: "white" } });
    // TURN_ON tells color WARM, then SHINE. SHINE's rows are found after WARM
    // stepped color, from the row as it is by then.
    await t.run((ctx) => power.send(ctx, lamp, { type: "TURN_ON" }));
    expect(await row()).toMatchObject({ powerState: { kind: "on", since: expect.any(Number) }, colorState: { kind: "colored", hue: 40 } });
    await t.run((ctx) => color.send(ctx, lamp, { type: "PAINT", hue: 30 }));
    await t.run((ctx) => color.send(ctx, lamp, { type: "RESET" }));
    expect(await row()).toMatchObject({ powerState: { kind: "on" }, colorState: { kind: "white" } });
    // Each machine's birth is in its own history, once.
    expect((await history(t, "power", lamp)).map(({ event, from, to }) => [event, from, to])).toEqual([
      ["INSTALL", "start", "off"],
      ["TURN_ON", "off", "on"],
    ]);
    expect((await history(t, "color", lamp)).map(({ event, by }) => [event, by])).toEqual([
      ["INSTALL", "anyone"],
      ["WARM", `power:${lamp}`],
      ["SHINE", `power:${lamp}`],
      ["PAINT", "anyone"],
      ["RESET", "anyone"],
    ]);
  });

  test("a start can't send or create", () => {
    const start = (transition: object) => ({ states: { start: { on: { MAKE: { to: "here", ...transition } } }, here: { on: { DROP: { to: "gone" } } }, gone: {} } });
    const events = { events: { anyone: { MAKE: {}, DROP: {} }, thing: { PING: {} } } };
    expect(defineThing({ ...start({ sends: [{ machine: "thing", event: "PING", onRefused: "ignore" }] }), ...events })).toContain(
      `"start" on MAKE can't send: its row may be born inside its creator's step.`,
    );
    expect(defineThing({ ...start({ effect: "make", creates: { machine: "thing", event: "MAKE" } }), ...events })).toContain(`"start" on MAKE can't create`);
  });
});

describe("timers", () => {
  test("a due time in the state's data: each heartbeat moves it, and it fires when they stop", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let beat = 0; beat < 3; beat++) {
      await advanceTime(t, HEARTBEAT_MS - 2_000);
      await t.run(async (ctx) => job.send(await internal(ctx), id, { type: "HEARTBEAT", note: `beat ${beat}` }));
    }
    expect((await jobState(t, id)).kind).toBe("running");
    await advanceTime(t, HEARTBEAT_MS + 100);
    // STALLED fired, and its guarded choice backed off: attempt 1 waits 4 seconds.
    expect(await jobState(t, id)).toMatchObject({ kind: "waiting", attempt: 1 });
  });

  test("two timers in one state: the fixed one fires even while heartbeats hold the other off", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let elapsed = 0; elapsed < MAX_RUN_MS; elapsed += 5_000) {
      await t.run(async (ctx) => job.send(await internal(ctx), id, { type: "HEARTBEAT", note: "busy" }));
      await advanceTime(t, 5_000);
    }
    expect(await jobState(t, id)).toEqual({ kind: "failed", attempt: 1, reason: "TOO_LONG" });
    // Leaving `running` left STALLED's deadline with it: nothing is pending, and the app has scheduled nothing.
    expect(await timers(t, job, id)).toEqual([]);
    expect(await appJobs(t)).toEqual([]);
  });

  test("a timer chooses through guards, and the backoff grows from the data", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let hop = 0; hop < 7 && (await jobState(t, id)).kind !== "failed"; hop++) await advanceTime(t, 20_000);
    // Stalled, waits 4 s; runs again, stalls, waits 16 s; third stall fails: no retries left.
    expect(await jobState(t, id)).toEqual({ kind: "failed", attempt: 3, reason: "STALLED" });
  });

  test("a timer whose step stays put fires again from now, and its last choice, with no guard, takes it on", async () => {
    const t = initFixtureTest();
    const watchedAt = Date.now();
    const id = await created(t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 3 })));
    const state = () => t.run(async (ctx) => (await ctx.db.get("polls", id))!.state);
    expect(await state()).toEqual({ kind: "watching", ticks: 0, stopAt: 3, tickAt: watchedAt + TICK_MS });
    await advanceTime(t, TICK_MS * 2 + 100);
    expect(await state()).toEqual({ kind: "watching", ticks: 2, stopAt: 3, tickAt: watchedAt + 3 * TICK_MS });
    expect(await timers(t, poll, id)).toEqual([{ event: "TICK", dueAt: watchedAt + 3 * TICK_MS }]);
    await advanceTime(t, TICK_MS * 3);
    // The third tick, then the fourth: its guard said no, so it went on to stopped.
    expect(await state()).toEqual({ kind: "stopped" });
    expect(await timers(t, poll, id)).toEqual([]);
    expect(await failing(t)).toEqual([]);
    // `history: false`: nothing is recorded.
    expect(await history(t, "poll", id)).toEqual([]);
  });

  test("`after` is a finite number above 0, and `to` its own state isn't a re-entry: both are definition errors", () => {
    const states = (here: object) => ({ events: { anyone: { MAKE: {}, AGAIN: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here, gone: {} } });
    // `after: 0` with a step that stays would fire it in a loop.
    for (const after of [0, -1, NaN, Infinity])
      expect(defineThing(states({ timers: { LATE: { at: "lateAt", after } }, on: { LATE: {}, AGAIN: { to: "gone" } } }))).toContain(
        `"here"'s timer LATE is after ${after} ms: it must be finite and above 0.`,
      );
    expect(defineThing(states({ on: { AGAIN: { to: "here" } } }))).toContain(`"here" on AGAIN goes to its own state: leave \`to\` out to stay.`);
  });

  test("a deadline that isn't a finite number is WRONG_STATE, and nothing is saved", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    const { dueAt } = (await testerState(t, id)) as { dueAt: number };
    for (const wrong of [NaN, Infinity]) {
      vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => ({ ...state, dueAt: wrong }));
      expect(await codeOf(poke(t, id))).toBe("WRONG_STATE");
    }
    expect(await timers(t, tester, id)).toEqual([{ event: "DUE", dueAt }]);
  });

  test("inspect shows this caller's events and the pending timers, not their jobs; a caller with no role gets null", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const inspection = await t.withIdentity(MIA).run((ctx) => job.inspect(ctx, id));
    // SUBMIT only starts a job, so a job that exists doesn't list it.
    expect(inspection).toEqual({
      kind: "running",
      events: [{ event: "CANCEL", to: null, allowed: false, code: "NOT_ACCEPTED", reasons: ["CANCEL isn't possible while running. It's possible from queued, waiting."] }],
      timers: expect.arrayContaining([
        { event: "STALLED", dueAt: Date.now() + HEARTBEAT_MS },
        { event: "TOO_LONG", dueAt: Date.now() + MAX_RUN_MS },
      ]),
    });
    // Someone else's job: none of its events are theirs, so it tells them nothing.
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.inspect(ctx, id))).toBeNull();
  });

  test("a timer whose step throws is recorded in the component, its writes undone, and retryFailingTimers delivers it", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    const { dueAt } = (await testerState(t, id)) as { dueAt: number };
    const spy = vi.spyOn(probe, "due").mockImplementationOnce(async (ctx) => {
      await (ctx as Ctx).db.insert("ledger", { note: "half done" });
      throw new Error("payments service unavailable");
    });
    await advanceTime(t, 61_000);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await testerState(t, id)).toMatchObject({ n: 0, dueAt });
    expect(await ledger(t)).toEqual([]);
    expect(await t.run((ctx) => tester.inspect(ctx, id))).toMatchObject({ timers: [{ event: "DUE", dueAt }] });
    // An operator finds it without knowing the row, and once it's fixed, retries it.
    expect(await failing(t)).toEqual([{ machine: "tester", subject: id, state: "idle", event: "DUE", dueAt, error: "payments service unavailable", attempts: 1, retryAt: dueAt + 60_000 }]);
    expect(await t.mutation(retryFailingTimers, { machine: "tester" })).toBe(1);
    await advanceTime(t, 100);
    expect(await testerState(t, id)).toMatchObject({ n: 1, dueAt: Date.now() - 100 + 60_000 });
    expect(await failing(t)).toEqual([]);
  });

  test("listFailingTimers runs from the app's internalQuery too, so a page can watch it live", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    expect(await failing(t)).toEqual([]);
    vi.spyOn(probe, "due").mockRejectedValueOnce(new Error("payments service unavailable"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toEqual([expect.objectContaining({ machine: "tester", subject: id, event: "DUE" })]);
    // A query built with Convex's own builder has no brand.
    expect(await codeOf(t.run((ctx) => machines.listFailingTimers(ctx as never)))).toBe("INTERNAL_ONLY");
  });

  test("a failing timer goes with its state: the row can still move on another way, and the loop forgets the failure", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "due").mockRejectedValue(new Error("payments are down"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toHaveLength(1);
    expect(await t.run((ctx) => tester.send(ctx, id, { type: "STOP" }))).toMatchObject({ to: "done" });
    expect(await timers(t, tester, id)).toEqual([]);
    // The failure's retry wakes the loop, which finds the deadline gone.
    await advanceTime(t, 60_000);
    expect(await failing(t)).toEqual([]);
  });

  test("a row whose deadline moved to one already due starts its failures over, rather than inheriting the old backoff", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "due").mockRejectedValue(new Error("payments are down"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toMatchObject([{ attempts: 1 }]);
    // The row's deadline moves to one already past, while the old failure's retry is still ahead.
    const moved = Date.now() - 1;
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => ({ ...state, dueAt: moved }));
    await poke(t, id);
    await advanceTime(t, 1_000);
    // The new deadline has failed once, so it waits the first backoff (a minute), not the second (five).
    const [failure] = await failing(t);
    expect(failure).toMatchObject({ subject: id, dueAt: moved, attempts: 1 });
    expect(failure.retryAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  test("a timer's step whose create is refused fails its delivery too, which listFailingTimers lists", async () => {
    const t = initFixtureTest();
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "empty" }, { type: "OPEN" })));
    await advanceTime(t, KIT_MS + 1_000);
    expect(await t.run(async (ctx) => (await ctx.db.get("kits", kitId))!.state)).toMatchObject({ kind: "open" });
    expect(await failing(t)).toEqual([expect.objectContaining({ machine: "kit", subject: kitId, state: "open", event: "LAPSED", error: expect.stringContaining("its start refused MADE") })]);
  });

  test("a delivery is skipped unless its row still holds that deadline, with or without the state it's due in", async () => {
    const t = initFixtureTest();
    const [id, other] = await makeTesters(t, 2);
    const { dueAt } = (await testerState(t, id)) as { dueAt: number };
    const deliverEvent = (args: Partial<ObjectType<typeof deliverEventArgs>>) => t.run(async (ctx) => (await machines.deliverEvent(await internal(ctx), { machine: "tester", id, event: "DUE", ...args })).status);
    // Another deadline, another state, or no deadline at all: nothing happens.
    expect(await deliverEvent({ dueAt: dueAt - 1 })).toBe("skipped");
    expect(await deliverEvent({ dueAt, state: "done" })).toBe("skipped");
    expect(await deliverEvent({})).toBe("skipped");
    // The deadline it holds, before its time: a timer never fires early.
    vi.setSystemTime(dueAt - 1);
    expect(await deliverEvent({ dueAt })).toBe("skipped");
    // At its time, with no state, as a job scheduled with a timer's due time carries it: delivered once, as the deadline moves on.
    vi.setSystemTime(dueAt);
    expect(await deliverEvent({ dueAt })).toBe("done");
    expect(await deliverEvent({ dueAt })).toBe("skipped");
    expect(await testerState(t, id)).toMatchObject({ n: 1, dueAt: dueAt + 60_000 });
    // A row that left the state, or is gone.
    await t.run((ctx) => tester.send(ctx, other, { type: "STOP" }));
    expect(await deliverEvent({ id: other, dueAt })).toBe("skipped");
    await t.run(async (ctx) => tester.purge(await internal(ctx), other));
    expect(await deliverEvent({ id: other, dueAt })).toBe("skipped");
  });

  test("a job scheduled for a timer's due time, which carries no state, and the loop deliver it once between them", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    const { dueAt } = (await testerState(t, id)) as { dueAt: number };
    const deliverRef = makeFunctionReference<"mutation", ObjectType<typeof deliverEventArgs>>("fixtures/machines.fixture:deliverEvent");
    await t.run((ctx) => ctx.scheduler.runAt(dueAt, deliverRef, { machine: "tester", id, event: "DUE", dueAt }));
    await advanceTime(t, 60_000);
    expect(await testerState(t, id)).toMatchObject({ n: 1, dueAt: dueAt + 60_000 });
    expect((await history(t, "tester", id)).map(({ event, by }) => [event, by])).toEqual([["MAKE", "anyone"], ["DUE", "timer"]]); // prettier-ignore
    expect(await failing(t)).toEqual([]);
  });
});

describe("effects return the whole next state, from inputs they can't change", () => {
  test("staying put returns the whole state; a partial, the wrong kind or an extra field is WRONG_STATE", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    expect(await poke(t, id)).toEqual({ from: "idle", to: "idle", created: {} });
    vi.spyOn(probe, "poke").mockImplementationOnce(async () => ({ n: 5 }));
    expect(await codeOf(poke(t, id))).toBe("WRONG_STATE");
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => ({ kind: "done", n: state.n }));
    expect(await codeOf(poke(t, id))).toBe("WRONG_STATE");
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => ({ ...state, extra: true }));
    expect(await codeOf(poke(t, id))).toBe("WRONG_STATE");
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 1 });
  });

  test("an effect that changes its input throws, rather than lose the update", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    // Compared with the mutated input, the result would look unchanged and nothing would be written.
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => {
      (state as { n: number }).n++;
      return state;
    });
    expect(await codeOf(poke(t, id))).toMatch(/read.only/);
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, args) => {
      (args as unknown as { row: { name: string } }).row.name = "renamed";
      return args.state;
    });
    expect(await codeOf(poke(t, id))).toMatch(/read.only/);
    expect(await testerState(t, id)).toMatchObject({ n: 0 });
  });

  test("an effect that writes into a buffer it was given still saves it: the step compares with a copy no callback gets", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    // Freezing can't stop a write into an ArrayBuffer, so compared with that input, the result would look unchanged and not be saved.
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => {
      new Uint8Array(state.data)[0] = 9;
      return state;
    });
    expect(await poke(t, id)).toMatchObject({ from: "idle", to: "idle" });
    const state = await testerState(t, id);
    expect(state.kind === "idle" && [...new Uint8Array(state.data)]).toEqual([9]);
  });

  test("a link gets the state the step entered frozen: it's the one object saved, compared and returned", async () => {
    const t = initFixtureTest();
    const [a] = await makeTesters(t, 1);
    vi.spyOn(probe, "targets").mockImplementationOnce((args) => {
      (args as unknown as { next: { n: number } }).next.n = 99;
      return [];
    });
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PING" })))).toMatch(/read.only/);
    expect(await testerState(t, a)).toMatchObject({ n: 0 });
  });

  test("an effect has no runMutation or runQuery: its nested mutation would step the row under it", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "poke").mockImplementationOnce(async (ctx, { state }) => {
      await (ctx as { runMutation: Loosely }).runMutation(makeFunctionReference("fixtures/machines.fixture:buildKit"), {});
      return state;
    });
    expect(await codeOf(poke(t, id))).toMatch(/not a function/);
    expect(await testerState(t, id)).toMatchObject({ n: 0 });
  });

  test("an effect can't write a machine's state, its own included, and a guard can't write at all", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "poke").mockImplementationOnce(async (ctx, { state }) => {
      await (ctx as Ctx).db.patch("testers", id, { state: { kind: "done", n: 99 } });
      return state;
    });
    expect(await codeOf(poke(t, id))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    vi.spyOn(probe, "ok").mockImplementationOnce(async (ctx) => {
      await (ctx as { db: { insert: Loosely } }).db.insert("ledger", { note: "sneaky" });
      return true;
    });
    expect(await codeOf(poke(t, id))).toMatch(/insert is not a function/);
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 0 });
  });

  test("a machine's code isn't on it, and its manifest is frozen: the diagram is what runs", () => {
    expect(Object.keys(tester)).not.toContain("implementation");
    expect(thrown(() => (tester.manifest.transitions as unknown[]).push({}))).toMatch(/not extensible/);
    expect(thrown(() => ((tester.manifest.transitions[0] as { to: string | null }).to = "done"))).toMatch(/read.only/);
  });
});

describe("creates", () => {
  test("an effect creates as many rows as it likes, outside the link budget, and the result lists them", async () => {
    const t = initFixtureTest();
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "big" }, { type: "OPEN" })));
    // Creates aren't charged to the link budget, so this doesn't throw LINK_BUDGET.
    const result = await t.run((ctx) => kit.send(ctx, kitId, { type: "BUILD", count: 101, retry: false }));
    expect(result).toMatchObject({ from: "open", to: "built" });
    const parts = await t.run((ctx) => ctx.db.query("parts").collect());
    expect(result.created).toEqual({ parts: parts.map((row) => row._id) });
    expect(parts).toHaveLength(101);
  });

  test("a failed create fails the mutation, even when the effect catches it, through the app's builder", async () => {
    const t = initFixtureTest();
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "kit" }, { type: "OPEN" })));
    const buildKit = makeFunctionReference<"mutation", { kitId: GenericId<"kits">; count: number; retry: boolean }>("fixtures/machines.fixture:buildKit");
    // The flaky part writes its charge and throws; the effect catches it and makes a good one.
    expect(await codeOf(t.mutation(buildKit, { kitId, count: 1, retry: true }))).toContain("The card was declined.");
    expect(await ledger(t)).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("parts").collect())).toEqual([]);
    expect(await t.run(async (ctx) => (await ctx.db.get("kits", kitId))!.state)).toMatchObject({ kind: "open" });
    expect(await t.mutation(buildKit, { kitId, count: 1, retry: false })).toMatchObject({ created: { parts: [expect.any(String)] } });
    expect(await ledger(t)).toEqual(["charged for a part"]);
  });

  test("an effect creates only what its transition declares, and creates what it declares", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, args) => {
      await ((args as unknown as { create: Loosely }).create as Loosely)(part, {}, { type: "MADE" });
      return args.state;
    });
    expect(await codeOf(poke(t, id))).toBe("UNDECLARED_CREATE");
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "kit" }, { type: "OPEN" })));
    expect(await codeOf(t.run((ctx) => kit.send(ctx, kitId, { type: "BUILD", count: 0, retry: false })))).toBe("UNDECLARED_CREATE");
  });
});

describe("creating a row that two machines share", () => {
  // An order is paid and shipped on one row. A cart's CHECKOUT creates it.
  const waiting = v.union(v.object({ kind: v.literal("waiting") }));
  const shop = defineSchema({
    carts: defineTable({ state: v.union(v.object({ kind: v.literal("open") }), v.object({ kind: v.literal("checkedOut") })) }),
    orders: defineTable({ paymentState: waiting, shippingState: waiting }),
  });
  const onOrders = <const N extends "payment" | "shipping">(name: N) =>
    defineMachine(
      shop,
      { name, table: "orders", field: `${name}State`, history: false, events: { cart: { PLACE: {} } }, states: { start: { on: { PLACE: { to: "waiting" } } }, waiting: {} } } as never,
      {} as never,
    );

  test.each(["payment", "shipping"] as const)("a `creates` naming %s starts both machines on one row", async (named) => {
    const orders = { payment: onOrders("payment"), shipping: onOrders("shipping") };
    const cart = defineMachine(
      shop,
      {
        name: "cart",
        table: "carts",
        history: false,
        callers: { anyone: "" },
        events: { anyone: { OPEN: {}, CHECKOUT: {} } },
        states: { start: { on: { OPEN: { to: "open" } } }, open: { on: { CHECKOUT: { to: "checkedOut", effect: "place", creates: { machine: named, event: "PLACE" } } } }, checkedOut: {} },
      },
      {
        callers: { anyone: () => true },
        effects: {
          place: async (_ctx, { create }) => {
            await create(orders[named] as never, {} as never, { type: "PLACE" } as never);
            return { kind: "checkedOut" as const };
          },
        },
      },
    );
    defineMachines(shop, [cart, orders.payment, orders.shipping], builders);
    const t = convexTest(shop, modules);
    const id = await created(t.run((ctx) => cart.create(ctx, {}, { type: "OPEN" })));
    await t.run((ctx) => cart.send(ctx, id, { type: "CHECKOUT" }));
    expect(await t.run((ctx) => ctx.db.query("orders").collect())).toMatchObject([{ paymentState: { kind: "waiting" }, shippingState: { kind: "waiting" } }]);
  });

  test("an event the machines take after their start still needs a link to each", () => {
    // `creates` starts both rows' machines, and sends neither anything later.
    const events = { events: { cart: { PLACE: {}, VOID: {} } } };
    const states = { start: { on: { PLACE: { to: "waiting" } } }, waiting: { on: { VOID: {} } } };
    const [payment, shipping] = ["payment", "shipping"].map((name) =>
      defineMachine(shop, { name, table: "orders", field: `${name}State`, history: false, ...events, states } as never, {} as never),
    );
    const cart = defineMachine(
      shop,
      {
        name: "cart",
        table: "carts",
        history: false,
        callers: { anyone: "" },
        events: { anyone: { OPEN: {}, CHECKOUT: {} } },
        states: {
          start: { on: { OPEN: { to: "open" } } },
          open: { on: { CHECKOUT: { to: "checkedOut", effect: "place", creates: { machine: "payment", event: "PLACE" }, sends: { machine: "payment", event: "VOID", onRefused: "ignore" } } } },
          checkedOut: {},
        },
      } as never,
      { callers: { anyone: () => true }, effects: { place: async () => ({ kind: "checkedOut" }) }, links: { "payment.VOID": () => [] } } as never,
    );
    const functions = {
      deliverEvent: makeFunctionReference<"mutation">("x:deliverEvent"),
      findDueTimers: makeFunctionReference<"query">("x:findDueTimers"),
      deliverDueTimers: makeFunctionReference<"mutation">("x:deliverDueTimers"),
    };
    expect(thrown(() => defineMachines(shop, [cart, payment, shipping], { ...builders, functions: functions as never }))).toContain(
      "shipping takes VOID from cart, which never sends it.",
    );
  });
});

describe("an app's db wrapper layered over the catalog's builder", () => {
  test.each(["pokeThroughTriggers", "pokeThroughRls"])("%s: send throws before the effect writes", async (name) => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "poke").mockImplementation(async (ctx, args) => {
      await (ctx as Ctx).db.insert("ledger", { note: "the effect wrote" });
      return { ...args.state, n: args.state.n + 1 };
    });
    const wrapped = makeFunctionReference<"mutation", { id: GenericId<"testers"> }>(`fixtures/machines.fixture:${name}`);
    expect(await t.mutation(wrapped, { id })).toBe("WRAPPED_DB");
    expect(await ledger(t)).toEqual([]);
  });

  test("inspect still reads through a wrapper, and purge throws before deleting", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    const rewrap = (ctx: Ctx) => ({ db: wrapDatabaseWriter({}, ctx.db as never, {}) });
    const look = customMutation(machines.internalMutation as never, customCtx(rewrap as never) as never)({ args: {}, handler: async (ctx: unknown) => await tester.inspect(ctx as Ctx, id) } as never);
    expect(await t.run((ctx) => handlerOf(look, ctx, {}))).toMatchObject({ kind: "idle" });
    const purge = customMutation(machines.internalMutation as never, customCtx(rewrap as never) as never)({ args: {}, handler: async (ctx: unknown) => await tester.purge(ctx as never, id, { force: true }) } as never);
    expect(await codeOf(t.run((ctx) => handlerOf(purge, ctx, {})))).toBe("WRAPPED_DB");
    expect(await t.run((ctx) => ctx.db.get("testers", id))).not.toBeNull();
  });

  test("a wrapper on the builder passed to defineMachines sees the machine's writes, and the guard stays on", async () => {
    const plain = defineSchema({ things: defineTable({ state: v.union(v.object({ kind: v.literal("here") }), v.object({ kind: v.literal("gone") })) }) });
    const seen: string[] = [];
    const triggers = new Triggers<DataModelFromSchemaDefinition<typeof plain>>();
    triggers.register("things", async (_ctx, change) => void seen.push(`${change.operation} ${change.newDoc?.state.kind}`));
    const thing = defineMachine(
      plain,
      { name: "thing", table: "things", history: false, callers: { anyone: "" }, events: { anyone: { MAKE: {}, DROP: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here: { on: { DROP: { to: "gone" } } }, gone: {} } },
      { callers: { anyone: () => true } },
    );
    const catalog = defineMachines(plain, [thing], { ...builders, mutation: customMutation(mutationGeneric as MutationBuilder<DataModelFromSchemaDefinition<typeof plain>, "public">, customCtx(triggers.wrapDB)) });
    const t = convexTest(plain, modules);
    const use = catalog.mutation({
      args: {},
      handler: async (ctx) => {
        const { id } = await thing.create(ctx, {}, { type: "MAKE" });
        await thing.send(ctx, id, { type: "DROP" });
        // @ts-expect-error things.state belongs to a machine
        return await codeOf(ctx.db.patch("things", id, { state: { kind: "here" } }));
      },
    });
    expect(await t.run((ctx) => handlerOf(use, ctx, {}))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(seen).toEqual(["insert here", "update gone"]);
  });
});

// A registered function's body, run on a convex-test ctx.
const handlerOf = (fn: unknown, ctx: object, args: object) => (fn as { _handler: (ctx: object, args: object) => Promise<unknown> })._handler(ctx, args);

describe("who may send what", () => {
  test("a role's events need its check, `server` events the internal ctx, and machines' and timers' events can't be sent", async () => {
    const t = initFixtureTest();
    const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect(await codeOf(t.run((ctx) => job.send(ctx, id, { type: "START" } as never)))).toBe("INTERNAL_ONLY");
    expect(await codeOf(t.run(async (ctx) => job.send(await internal(ctx), id, { type: "STALLED" } as never)))).toBe("INVALID_EVENT");
    expect(await codeOf(t.withIdentity({ subject: "sam" }).run((ctx) => job.send(ctx, id, { type: "CANCEL" })))).toBe("NOT_ALLOWED");
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.trySend(ctx, id, { type: "CANCEL" }))).toMatchObject({ status: "rejected", code: "NOT_ALLOWED" });
    // Internal code runs the role's check too: it isn't Mia.
    expect(await codeOf(t.run(async (ctx) => job.send(await internal(ctx), id, { type: "CANCEL" })))).toBe("NOT_ALLOWED");
    expect(await t.run(async (ctx) => job.trySend(await internal(ctx), id, { type: "CANCEL" }))).toMatchObject({ status: "rejected", code: "NOT_ALLOWED" });
    expect(await t.withIdentity(MIA).run((ctx) => job.send(ctx, id, { type: "CANCEL" }))).toMatchObject({ to: "failed" });
    expect((await history(t, "job", id)).at(-1)).toMatchObject({ event: "CANCEL", by: "owner" });
  });

  test("an uncaught refusal rolls back earlier writes; a caught refusal before writing leaves them intact", async () => {
    const t = initFixtureTest();
    const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    // Uncaught refusal rolls back a surrounding write in the same mutation.
    await expect(
      t.withIdentity({ subject: "sam" }).run(async (ctx) => {
        await ctx.db.insert("ledger", { note: "should roll back" });
        await job.send(ctx, id, { type: "CANCEL" });
      }),
    ).rejects.toMatchObject({ data: { code: "NOT_ALLOWED" } });
    expect(await ledger(t)).toEqual([]);
    // Caught refusal happened before any write, so it does not poison the transaction.
    const caught = await t.withIdentity({ subject: "sam" }).run(async (ctx) => {
      await ctx.db.insert("ledger", { note: "kept after catching refusal" });
      try {
        await job.send(ctx, id, { type: "CANCEL" });
        return "unexpected";
      } catch (error) {
        return error instanceof ConvexError ? (error.data as { code: string }).code : String(error);
      }
    });
    expect(caught).toBe("NOT_ALLOWED");
    expect(await ledger(t)).toEqual(["kept after catching refusal"]);
  });

  test("a wrong table's ID, a malformed payload, and a stored state the machine doesn't know are refused, without the state in the message", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Lamp" }, { type: "INSTALL" })));
    expect(await codeOf(t.run(async (ctx) => job.send(await internal(ctx), lamp as never, { type: "FINISH" })))).toBe("NOT_FOUND");
    expect(await codeOf(t.run(async (ctx) => job.send(await internal(ctx), id, { type: "HEARTBEAT", note: 5 } as never)))).toBe("INVALID_EVENT");
    // A row whose state isn't one of the machine's, or is a known kind
    // without its data (schema validation off, a migration, a bad import).
    const stored = (state: object, look = false) =>
      t.run(async (ctx) => {
        const db = { ...ctx.db, normalizeId: ctx.db.normalizeId, get: async () => ({ _id: id, owner: "mia", state }) };
        try {
          if (look) await job.inspect({ ...ctx, db } as never, id);
          else await job.send(await internal({ ...ctx, db } as never), id, { type: "FINISH" });
        } catch (error) {
          return (error as ConvexError<{ code: string; message: string }>).data;
        }
      });
    expect(await stored({ kind: "lost", secret: "s3cret" })).toEqual({ code: "UNKNOWN_STATE", message: "A jobs row's state isn't one of job's states." });
    // A known kind with the wrong data is one fixed sentence: the validator's own quotes the value. Inspect checks the row before any role.
    for (const look of [false, true])
      for (const state of [{ kind: "running", attempt: 1, secret: "s3cret" }, { kind: "running", attempt: "s3cret", deadline: 1, note: "" }])
        expect(await stored(state, look)).toEqual({ code: "UNKNOWN_STATE", message: "A jobs row's state isn't a valid running." });
  });

  test("inspect checks the events it's given as send does", async () => {
    const t = initFixtureTest();
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Lamp" }, { type: "INSTALL" })));
    expect(await codeOf(t.run((ctx) => color.inspect(ctx, lamp, [{ type: "PAINT", hue: "red" } as never])))).toBe("INVALID_EVENT");
    expect(await codeOf(t.run((ctx) => color.inspect(ctx, lamp, [{ type: "NOPE" } as never])))).toBe("INVALID_EVENT");
  });

  test("an event with required payload fields is needs_input until the page supplies one, with no guessed `to`", async () => {
    const t = initFixtureTest();
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Lamp" }, { type: "INSTALL" })));
    const events = async (given?: { type: "PAINT"; hue: number }[]) => (await t.run((ctx) => color.inspect(ctx, lamp, given)))!.events;
    expect(await events()).toEqual([
      { event: "PAINT", to: null, allowed: "needs_input", reasons: [] },
      { event: "RESET", to: null, allowed: false, code: "NOT_ACCEPTED", reasons: ["RESET isn't possible while white. It's possible from warm, colored."] },
    ]);
    expect((await events([{ type: "PAINT", hue: 10 }]))[0]).toEqual({ event: "PAINT", to: "colored", allowed: true, reasons: [] });
  });

  test("a machine whose role sends only a start event inspects to an object, which its own validator takes", async () => {
    const things = defineSchema({ things: defineTable({ owner: v.string(), state: v.union(v.object({ kind: v.literal("open") }), v.object({ kind: v.literal("done") })) }) });
    // The owner creates it, and the server moves it on: no event of the owner's for a row that exists.
    const thing = defineMachine(
      things,
      {
        name: "thing",
        table: "things",
        history: false,
        callers: { owner: "Only its owner can do that." },
        events: { owner: { CREATE: {} }, server: { FINISH: {} } },
        states: { start: { on: { CREATE: { to: "open" } } }, open: { on: { FINISH: { to: "done" } } }, done: {} },
      },
      { callers: { owner: async (ctx, { row }) => (await ctx.auth.getUserIdentity())?.subject === row.owner } },
    );
    defineMachines(things, [thing], builders);
    const t = convexTest(things, modules).withIdentity(MIA);
    const id = await created(t.run((ctx) => thing.create(ctx, { owner: "mia" }, { type: "CREATE" })));
    const inspection = await t.run((ctx) => thing.inspect(ctx, id));
    expect(inspection).toEqual({ kind: "open", events: [], timers: [] });
    // The owner has no events for an existing row, but has a role, so inspect returns an object, not null.
    expect(validate(thing.results.inspect, inspection)).toBe(true);
    expect(validate(thing.results.inspect, null)).toBe(true);
    expect(validate(thing.results.inspect, { ...inspection, events: [{ event: "CREATE", to: null, allowed: false, reasons: [] }] })).toBe(false);
  });

  test("every method refuses until its machine is in a catalog, inspect too", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    const loner = defineMachine(
      schema,
      {
        name: "loner",
        table: "testers",
        callers: { anyone: "" },
        events: { anyone: { MAKE: { dueAt: v.number() }, STOP: {} } },
        states: { start: { on: { MAKE: { to: "idle", effect: "make" } } }, idle: { on: { STOP: { to: "done", effect: "stop" } } }, done: {} },
      },
      {
        callers: { anyone: () => true },
        effects: { make: async (_ctx, { event }) => ({ kind: "idle", n: 0, dueAt: event.dueAt, data: new ArrayBuffer(1) }), stop: async (_ctx, { state }) => ({ kind: "done", n: state.n }) },
      },
    );
    // It names both causes: a machine left out, and a file that never loads the catalog.
    const refused = "loner isn't in a catalog: add it to defineMachines, or import convex/machines (or convex/functions) in this file so the catalog loads.";
    expect(await codeOf(t.run((ctx) => loner.create(ctx, { name: "x" }, { type: "MAKE", dueAt: 1 })))).toContain(refused);
    expect(await codeOf(t.run((ctx) => loner.send(ctx, id, { type: "STOP" })))).toContain(refused);
    expect(await codeOf(t.run((ctx) => loner.inspect(ctx, id)))).toContain(refused);
    expect(await codeOf(t.run(async (ctx) => loner.purge(await internal(ctx), id)))).toContain(refused);
  });
});

describe("links", () => {
  async function setup() {
    const t = initFixtureTest();
    const roomId = await created(t.run((ctx) => room.create(ctx, { name: "Lobby" }, { type: "OPEN", inside: 3 })));
    const guests: GenericId<"guests">[] = [];
    for (const name of ["Mia", "Sam", "Ali"]) guests.push(await created(t.run((ctx) => guest.create(ctx, { roomId, name }, { type: "ARRIVE" }))));
    const roomState = () => t.run(async (ctx) => (await ctx.db.get("rooms", roomId))!.state);
    const guestKinds = () => t.run(async (ctx) => Promise.all(guests.map(async (id) => (await ctx.db.get("guests", id))!.state.kind)));
    return { t, roomId, guests, roomState, guestKinds };
  }

  test("`from` tells the receiver which row sent it, and history says so", async () => {
    const { t, roomId, guests, roomState } = await setup();
    expect(await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }))).toEqual({ from: "inside", to: "left", created: {} });
    expect(await roomState()).toEqual({ kind: "open", inside: 2, lastLeft: guests[0] });
    expect((await history(t, "room", roomId)).at(-1)).toMatchObject({ kind: "step", event: "GUEST_LEFT", by: `guest:${guests[0]}` });
  });

  test("a fan-out to the rows a query found: the ones that refuse are ignored, and recorded in the sender's history", async () => {
    const { t, roomId, guests, roomState, guestKinds } = await setup();
    await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    expect(await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }))).toMatchObject({ from: "open", to: "closed" });
    expect((await roomState()).kind).toBe("closed");
    expect(await guestKinds()).toEqual(["left", "sentHome", "sentHome"]);
    // One row for the step, then one for what was ignored, in the order they happened.
    expect((await history(t, "room", roomId)).slice(-2).map(({ kind, event, reasons }) => [kind, event, reasons])).toEqual([
      ["step", "CLOSE", []],
      ["ignored", "CLOSE", [`guest ${guests[0]} refused ROOM_CLOSED: left is final. Nothing more can happen.`]],
    ]);
  });

  test("a guest can leave a closed room, and a purged one: the room refuses, and the guest leaves anyway", async () => {
    const { t, roomId, guestKinds } = await setup();
    await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }));
    const late = await created(t.run((ctx) => guest.create(ctx, { roomId, name: "Kim" }, { type: "ARRIVE" })));
    expect(await t.run((ctx) => guest.send(ctx, late, { type: "LEAVE" }))).toMatchObject({ to: "left" });
    expect((await history(t, "guest", late)).at(-1)).toMatchObject({ kind: "ignored", event: "LEAVE", reasons: [expect.stringContaining("refused GUEST_LEFT")] });
    expect(await guestKinds()).toEqual(["sentHome", "sentHome", "sentHome"]);
    // A closed room is final, so it can be purged. A room that's gone refuses the same way.
    await t.run(async (ctx) => room.purge(await internal(ctx), roomId));
    const last = await created(t.run((ctx) => guest.create(ctx, { roomId, name: "Lee" }, { type: "ARRIVE" })));
    expect(await t.run((ctx) => guest.send(ctx, last, { type: "LEAVE" }))).toMatchObject({ to: "left" });
    expect((await history(t, "guest", last)).at(-1)).toMatchObject({ kind: "ignored", reasons: [`room ${roomId} refused GUEST_LEFT: No rooms row with that ID.`] });
  });

  test("an ignore link's receiver that throws fails the sender's step, as it would inline: nothing commits, so it's retried", async () => {
    const t = initFixtureTest();
    const [a, b] = await makeTesters(t, 2);
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? b : []));
    vi.spyOn(probe, "echo").mockImplementationOnce(async (ctx) => {
      await (ctx as Ctx).db.insert("ledger", { note: "the echo's write" });
      throw new Error("The echo broke.");
    });
    // Recorded as ignored, the sender's step would stand and nothing would retry the receiver.
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PING" })))).toContain("The echo broke.");
    expect([(await testerState(t, a)).n, (await testerState(t, b)).n]).toEqual([0, 0]);
    expect(await ledger(t)).toEqual([]);
    // Fixed, the receiver's step commits with the sender's, from its own sub-transaction.
    expect(await t.run((ctx) => tester.send(ctx, a, { type: "PING" }))).toEqual({ from: "idle", to: "idle", created: {} });
    expect([(await testerState(t, a)).n, (await testerState(t, b)).n]).toEqual([1, 10]);
  });

  test("a refusal below an ignore link is ignored too: the receiver's rollback link was refused, so its writes are undone and the sender's step stands", async () => {
    const t = initFixtureTest();
    const [a, b, done] = await makeTesters(t, 3);
    await t.run((ctx) => tester.send(ctx, done, { type: "STOP" }));
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? b : id === b ? done : []));
    expect(await t.run((ctx) => tester.send(ctx, a, { type: "PING" }))).toMatchObject({ to: "idle" });
    expect([(await testerState(t, a)).n, (await testerState(t, b)).n]).toEqual([1, 0]);
    expect((await history(t, "tester", a)).at(-1)).toMatchObject({
      kind: "ignored",
      reasons: [`tester ${b} refused ECHO: tester's ECHO step sent ECHO, and the tester refused it: done is final. Nothing more can happen.`],
    });
  });

  test("a branch an ignore link isolates spends the step's budget, refused or not: past 100 links the step fails", async () => {
    const t = initFixtureTest();
    const [a, b1, b2, done, ...leaves] = await makeTesters(t, 64);
    await t.run((ctx) => tester.send(ctx, done, { type: "STOP" }));
    // a tells b1 and b2 (ignore); each tells 60 leaves (rollback), and then a tester that refuses.
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? [b1, b2] : id === b1 || id === b2 ? [...leaves, done] : []));
    const echoes = vi.spyOn(probe, "echo");
    // A refused branch still spends the budget: b1 and its 60 leaves, then b2 and the 37 the budget has left.
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PING" })))).toBe("LINK_BUDGET");
    expect(echoes.mock.calls.length).toBe(99);
  });

  test("a refused birth that an ignore link's receiver caught comes back with the budget too, so the step's limits stay on", async () => {
    const t = initFixtureTest();
    await t.run((ctx) => kit.create(ctx, { name: "empty" }, { type: "OPEN" }));
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "kit" }, { type: "OPEN" })));
    const [a, ...others] = await makeTesters(t, 101);
    // The kit's FILL caught a part the empty kit's start refused and made its own, so its step fails as it returns: a refusal, ignored, its writes undone.
    expect(await t.run((ctx) => tester.send(ctx, a, { type: "STOCK" }))).toMatchObject({ from: "idle", to: "idle" });
    expect(await t.run(async (ctx) => (await ctx.db.get("kits", kitId))!.state)).toMatchObject({ kind: "open" });
    expect(await ledger(t)).toEqual([]);
    expect((await history(t, "tester", a)).at(-1)).toMatchObject({
      kind: "ignored",
      reasons: [`kit ${kitId} refused FILL: kit created a part, and its start refused MADE: The kit is empty.`],
    });
    // With 100 echoes after it, 101 links. The delivery throws that failure itself, with the budget it left; left to its builder, it came back
    // without one, the tester's budget became undefined, and no link after it was counted, so all 101 ran.
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? others : []));
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "STOCK" })))).toBe("LINK_BUDGET");
  });

  test("a bug a receiver's effect caught fails its step as the effect ends, so no refusal can pass the branch off as refused", async () => {
    const t = initFixtureTest();
    const empty = await created(t.run((ctx) => kit.create(ctx, { name: "empty" }, { type: "OPEN" })));
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "kit" }, { type: "OPEN" })));
    const [a] = await makeTesters(t, 1);
    // A flaky part writes its charge and throws, a bug; the empty kit's part is refused by its start.
    const [bug, good] = [{ kitId, flaky: true, caught: true }, { kitId, flaky: false, caught: false }];
    const refusal = (caught: boolean) => ({ kitId: empty, flaky: false, caught });
    for (const parts of [
      // The effect catches the bug and makes a good part, and the kit's rollback link to its parts after it is refused.
      [bug, good],
      // A refusal it caught before the bug, and one it didn't catch after it: the bug is the failure either way.
      [refusal(true), bug, good],
      [bug, refusal(false)],
    ]) {
      const fill = vi.spyOn(probe, "fill").mockReturnValueOnce(parts);
      // The refusal mustn't stand for the branch, or the tester's step would be done and the card's error lost.
      expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "STOCK" }))), JSON.stringify(parts)).toContain("The card was declined.");
      expect(fill).toHaveBeenCalledTimes(1);
      fill.mockRestore();
    }
    // The kit's step failed before saving or sending anything, and the tester's with it.
    expect(await t.run(async (ctx) => (await ctx.db.get("kits", kitId))!.state)).toMatchObject({ kind: "open" });
    expect(await t.run((ctx) => ctx.db.query("parts").collect())).toEqual([]);
    expect(await ledger(t)).toEqual([]);
    expect(await testerState(t, a)).toMatchObject({ n: 0 });
  });

  test("a delivery holds a link's depth and budget to the limits as it arrives, so no caller can lift them", async () => {
    const t = initFixtureTest();
    const deliverEvent = (args: ObjectType<typeof deliverEventArgs>) => t.run(async (ctx) => machines.deliverEvent(await internal(ctx), args));
    // From depth -100 the TAP cycle would run its ten hops; from 0, its fifth is too deep.
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 10 })));
    expect(await codeOf(deliverEvent({ machine: "ping", id, event: "TAP", link: { machine: "ping", id, depth: -100, budget: 100 } }))).toBe("LINK_DEPTH");
    // A budget above 100 is 100, and NaN is 0: an echo's 101 onward links are too many for either.
    const [a, ...others] = await makeTesters(t, 102);
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? others : []));
    for (const budget of [1e9, NaN])
      expect(await codeOf(deliverEvent({ machine: "tester", id: a, event: "ECHO", link: { machine: "tester", id: a, depth: 0, budget } })), `budget ${budget}`).toBe("LINK_BUDGET");
  });

  test("a rollback link's receiver steps inline: when it throws or refuses, the whole mutation fails, both steps or neither", async () => {
    const t = initFixtureTest();
    const [a, b] = await makeTesters(t, 2);
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? b : []));
    vi.spyOn(probe, "echo").mockRejectedValueOnce(new Error("The echo broke."));
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PUSH" })))).toContain("The echo broke.");
    await t.run((ctx) => tester.send(ctx, b, { type: "STOP" }));
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PUSH" })))).toBe("LINK_REFUSED");
    expect(await testerState(t, a)).toMatchObject({ n: 0 });
  });

  test("a link's rows must be IDs of its receiver's table: anything else is LINK_TARGET, and nothing is half done", async () => {
    const t = initFixtureTest();
    const [a] = await makeTesters(t, 1);
    const kitId = await created(t.run((ctx) => kit.create(ctx, { name: "kit" }, { type: "OPEN" })));
    for (const wrong of [undefined, kitId, [a, "nonsense"]]) {
      vi.spyOn(probe, "targets").mockReturnValueOnce(wrong);
      expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PING" })))).toBe("LINK_TARGET");
    }
    expect(await testerState(t, a)).toMatchObject({ n: 0 });
  });

  test("past the link budget, the step fails whatever its links' policy: an ignore link's limits are its sender's", async () => {
    const t = initFixtureTest();
    const roomId = await created(t.run((ctx) => room.create(ctx, { name: "Hall" }, { type: "OPEN", inside: 101 })));
    await t.run(async (ctx) => {
      for (let index = 0; index < 101; index++) await guest.create(ctx, { roomId, name: `g${index}` }, { type: "ARRIVE" });
    });
    // Recorded as ignored, the 101st would leave the room closed with a guest who never heard.
    expect(await codeOf(t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" })))).toBe("LINK_BUDGET");
    expect((await t.run(async (ctx) => (await ctx.db.get("rooms", roomId))!.state)).kind).toBe("open");
    const kinds = await t.run(async (ctx) => (await ctx.db.query("guests").collect()).map((row) => row.state.kind));
    expect(kinds.filter((kind) => kind === "inside")).toHaveLength(101);
  });

  test("a rollback cycle that ends runs to its end, four deep at most, and each hop sees the last one's state", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 4 })));
    await t.run((ctx) => ping.send(ctx, id, { type: "KICK" }));
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state)).toEqual({ kind: "counting", hits: 4, stopAt: 4 });
    // Each step's row is written as it's saved, before its links run: in order.
    expect((await history(t, "ping", id)).map(({ event }) => event)).toEqual(["CREATE", "KICK", "HIT", "HIT", "HIT", "HIT"]);
  });

  test("an ignore cycle that ends runs to its end, each hop in its own sub-transaction, and the result's `to` is where its links left the row", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 4 })));
    // NUDGE stays, and the last TAP stops the row: `to` is `stopped`, not `counting`, where the step went before its links.
    expect(await t.run((ctx) => ping.send(ctx, id, { type: "NUDGE" }))).toEqual({ from: "counting", to: "stopped", created: {} });
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state)).toEqual({ kind: "stopped", hits: 4 });
    expect((await history(t, "ping", id)).map(({ event, to }) => `${event} ${to}`)).toEqual([
      "CREATE counting",
      "NUDGE counting",
      "TAP counting",
      "TAP counting",
      "TAP counting",
      "TAP stopped",
    ]);
  });

  test("a runaway ignore cycle isn't isolated: LINK_DEPTH fails the step that began it, and every hop rolls back", async () => {
    const t = initFixtureTest();
    for (const stopAt of [5, 1_000]) {
      const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt })));
      expect(await codeOf(t.run((ctx) => ping.send(ctx, id, { type: "NUDGE" })))).toBe("LINK_DEPTH");
      expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state)).toEqual({ kind: "counting", hits: 0, stopAt });
    }
  });

  test("a runaway rollback cycle throws LINK_DEPTH, and rolls every hop back", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 1_000 })));
    expect(await codeOf(t.run((ctx) => ping.send(ctx, id, { type: "KICK" })))).toBe("LINK_DEPTH");
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state.hits)).toBe(0);
  });

  test("a rollback fan-out within the budget is delivered; past it, LINK_BUDGET rolls it all back", async () => {
    const t = initFixtureTest();
    const make = (count: number) =>
      t.run(async (ctx) => {
        const ids = [];
        for (let index = 0; index < count; index++) ids.push(await created(ping.create(ctx, {}, { type: "CREATE", stopAt: 1 })));
        return ids;
      });
    const hits = () => t.run(async (ctx) => (await ctx.db.query("pings").collect()).map((row) => row.state.hits));
    const ids = await make(50);
    await t.run((ctx) => ping.send(ctx, ids[0], { type: "KICK_ALL" }));
    expect(await hits()).toEqual(Array(50).fill(1));
    await make(51);
    expect(await codeOf(t.run((ctx) => ping.send(ctx, ids[0], { type: "KICK_ALL" })))).toBe("LINK_BUDGET");
    expect((await hits()).slice(0, 50)).toEqual(Array(50).fill(1));
  });

  test("two sends on one ctx at once throw CONCURRENT_SEND: awaited in turn, both count", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 1 })));
    const hits = () => t.run(async (ctx) => (await ctx.db.get("pings", id))!.state.hits);
    const settled = await t.run(async (ctx) =>
      (await Promise.allSettled([ping.send(ctx, id, { type: "KICK" }), ping.send(ctx, id, { type: "KICK" })])).map((item) =>
        item.status === "rejected" ? (item.reason as ConvexError<{ code: string }>).data.code : item.value.to,
      ),
    );
    expect(settled).toEqual(["counting", "CONCURRENT_SEND"]);
    expect(await hits()).toBe(1);
    await t.run(async (ctx) => {
      await ping.send(ctx, id, { type: "KICK" });
      await ping.send(ctx, id, { type: "KICK" });
    });
    expect(await hits()).toBe(3);
  });
});

describe("purge and the operator's functions", () => {
  test("refuses a row that isn't in a final state unless forced, then deletes it and records it: its deadlines go with it", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    expect(await timers(t, job, id)).toHaveLength(2);
    expect(await codeOf(t.run((ctx) => job.purge(ctx as never, id)))).toBe("INTERNAL_ONLY");
    expect(await codeOf(t.run(async (ctx) => job.purge(await internal(ctx), id)))).toBe("NOT_FINAL");
    await t.run(async (ctx) => job.purge(await internal(ctx), id, { force: true }));
    expect(await t.run((ctx) => ctx.db.get("jobs", id))).toBeNull();
    expect((await history(t, "job", id)).at(-1)).toMatchObject({ kind: "purged", event: "", from: "running", to: "", by: "server", reasons: ["forced"] });
    await advanceTime(t, MAX_RUN_MS + 1_000);
    expect(await history(t, "job", id)).toHaveLength(3);
    expect(await appJobs(t)).toEqual([]);
  });

  test("a purged row's failing timer is stale, and the loop forgets it at its next run", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "due").mockRejectedValue(new Error("payments are down"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toHaveLength(1);
    await t.run(async (ctx) => tester.purge(await internal(ctx), id, { force: true }));
    expect(await failing(t)).toHaveLength(1);
    await advanceTime(t, 60_000);
    expect(await failing(t)).toEqual([]);
  });

  test("pruning history is bounded, oldest first, and keeps what's newer", async () => {
    const t = initFixtureTest();
    const fact = { machine: "job", subject: "j", kind: "step" as const, event: "E", from: "a", to: "b", by: "server", reasons: [] };
    const write = (count: number) => t.run((ctx) => ctx.runMutation(components.stateMachines.lib.record, { facts: Array.from({ length: count }, () => fact) }));
    await write(601);
    vi.advanceTimersByTime(1_000);
    const before = Date.now();
    await write(5);
    const prune = () => t.run(async (ctx) => machines.pruneHistory(await internal(ctx), { before }));
    expect(await prune()).toEqual({ deleted: 500, more: true });
    expect(await prune()).toEqual({ deleted: 101, more: false });
    expect(await history(t, "job", "j")).toHaveLength(5);
  });

  test("the delivery mutation and the operator's functions need the internal brand, like purge", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    // A type error without the casts (types.check.ts), and INTERNAL_ONLY with them.
    const calls: ((ctx: Ctx) => Promise<unknown>)[] = [
      (ctx: Ctx) => machines.deliverEvent(ctx as never, { machine: "tester", id, event: "DUE", dueAt: Date.now() + 60_000 }),
      (ctx: Ctx) => machines.findDueTimers(ctx as never, {} as never),
      (ctx: Ctx) => machines.deliverDueTimers(ctx as never, { items: [], stale: [] } as never),
      (ctx: Ctx) => machines.listFailingTimers(ctx as never),
      (ctx: Ctx) => machines.retryFailingTimers(ctx as never, {}),
      (ctx: Ctx) => machines.wakeTimerLoop(ctx as never),
      (ctx: Ctx) => machines.pruneHistory(ctx as never, { before: Date.now() }),
    ];
    for (const call of calls) expect(await codeOf(t.run((ctx) => call(ctx)))).toBe("INTERNAL_ONLY");
    expect(await codeOf(t.run(async (ctx) => machines.deliverEvent(await internal(ctx), { machine: "nope", id, event: "DUE" })))).toContain(`No machine "nope" in the catalog.`);
  });

  test("defineFunctions() registers the catalog's seven, all internal, and an operator runs them as they are", async () => {
    const names = ["deliverEvent", "findDueTimers", "deliverDueTimers", "listFailingTimers", "retryFailingTimers", "wakeTimerLoop", "pruneHistory"] as const;
    expect(Object.fromEntries(names.map((name) => [name, kindOf(fixture[name])]))).toEqual({
      ...{ deliverEvent: "internal mutation", findDueTimers: "internal query", deliverDueTimers: "internal mutation", listFailingTimers: "internal query" },
      ...{ retryFailingTimers: "internal mutation", wakeTimerLoop: "internal mutation", pruneHistory: "internal mutation" },
    });
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    vi.spyOn(probe, "due").mockRejectedValueOnce(new Error("payments service unavailable"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toEqual([expect.objectContaining({ machine: "tester", subject: id, event: "DUE" })]);
    expect(await t.mutation(retryFailingTimers, { machine: "tester" })).toBe(1);
    expect(await t.mutation(makeFunctionReference<"mutation", Record<string, never>, null>("fixtures/machines.fixture:wakeTimerLoop"), {})).toBeNull();
    const prune = makeFunctionReference<"mutation", { before: number }, { deleted: number; more: boolean }>("fixtures/machines.fixture:pruneHistory");
    expect(await t.mutation(prune, { before: 0 })).toEqual({ deleted: 0, more: false });
  });
});

describe("an operator's survey, and the viewer's functions", () => {
  test("survey decides every event the state takes, whoever sends it, as send would past the role's check, and writes nothing", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const before = await t.run((ctx) => ctx.db.get("jobs", id));
    // No identity, so no role: inspect has nothing to say, and survey lists the server's and the timers' events too.
    expect(await t.run((ctx) => job.inspect(ctx, id))).toBeNull();
    const survey = await t.run(async (ctx) => job.survey(await internal(ctx), id));
    expect(survey).toEqual({
      kind: "running",
      state: { kind: "running", attempt: 1, deadline: Date.now() + HEARTBEAT_MS, note: "", tooLongAt: Date.now() + MAX_RUN_MS },
      events: [
        { event: "HEARTBEAT", from: "server", to: null, allowed: "needs_input", reasons: [], guards: [], fields: ["note"] },
        { event: "FINISH", from: "server", to: "done", allowed: true, reasons: [], guards: [], fields: [] },
        { event: "STALLED", from: "timer", to: "waiting", allowed: true, reasons: [], guards: [{ guard: "retriesLeft", passed: true }], fields: [] },
        { event: "TOO_LONG", from: "timer", to: "failed", allowed: true, reasons: [], guards: [], fields: [] },
      ],
      timers: expect.arrayContaining([
        { event: "STALLED", dueAt: Date.now() + HEARTBEAT_MS },
        { event: "TOO_LONG", dueAt: Date.now() + MAX_RUN_MS },
      ]),
    });
    // With a payload to try, HEARTBEAT is decided: it stays put. A malformed one is refused as send refuses it.
    const tried = await t.run(async (ctx) => job.survey(await internal(ctx), id, { events: [{ type: "HEARTBEAT", note: "hi" }] }));
    expect(tried!.events[0]).toEqual({ event: "HEARTBEAT", from: "server", to: null, allowed: true, reasons: [], guards: [], fields: ["note"] });
    expect(await codeOf(t.run(async (ctx) => job.survey(await internal(ctx), id, { events: [{ type: "HEARTBEAT" }] })))).toBe("INVALID_EVENT");
    // A role's event, with no one holding the role: what `send` would decide once past its check.
    const queued = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect((await t.run(async (ctx) => job.survey(await internal(ctx), queued)))!.events).toEqual([
      { event: "START", from: "server", to: "running", allowed: true, reasons: [], guards: [], fields: [] },
      { event: "CANCEL", from: "owner", to: "failed", allowed: true, reasons: [], guards: [], fields: [] },
    ]);
    // It's an operator's read: the internal ctx only (a query's too), and null for a row that's gone.
    expect(await codeOf(t.run((ctx) => job.survey(ctx as never, id)))).toBe("INTERNAL_ONLY");
    expect(await t.query(makeFunctionReference<"query", { id: string }>("fixtures/machines.fixture:surveyJob"), { id })).toMatchObject({ kind: "running", events: [{ event: "HEARTBEAT" }, { event: "FINISH" }, { event: "STALLED" }, { event: "TOO_LONG" }] });
    await t.run(async (ctx) => job.purge(await internal(ctx), queued, { force: true }));
    expect(await t.run(async (ctx) => job.survey(await internal(ctx), queued))).toBeNull();
    // Nothing was written: the row, and its history, are as they were.
    expect(await t.run((ctx) => ctx.db.get("jobs", id))).toEqual(before);
    expect(await history(t, "job", id)).toHaveLength(2);
  });

  test("survey says which guard refused and why, a final state has no events, and a machine's event with no guard needs no sender", async () => {
    const t = initFixtureTest();
    const pollId = await created(t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 0 })));
    expect((await t.run(async (ctx) => poll.survey(await internal(ctx), pollId)))!.events).toEqual([
      { event: "TICK", from: "timer", to: "stopped", allowed: true, reasons: [], guards: [{ guard: "more", passed: false }], fields: [] },
      { event: "STOP", from: "anyone", to: "stopped", allowed: true, reasons: [], guards: [], fields: [] },
    ]);
    await t.run((ctx) => poll.send(ctx, pollId, { type: "STOP" }));
    expect(await t.run(async (ctx) => poll.survey(await internal(ctx), pollId))).toEqual({ kind: "stopped", state: { kind: "stopped" }, events: [], timers: [] });
    const roomId = await created(t.run((ctx) => room.create(ctx, { name: "Lobby" }, { type: "OPEN", inside: 1 })));
    expect((await t.run(async (ctx) => room.survey(await internal(ctx), roomId)))!.events).toEqual([
      { event: "CLOSE", from: "anyone", to: "closed", allowed: true, reasons: [], guards: [], fields: [] },
      { event: "GUEST_LEFT", from: "guest", to: null, allowed: true, reasons: [], guards: [], fields: [] },
    ]);
  });

  test("the viewer's functions answer null until the app's read check passes, and its send refuses unless a send check passes too", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    let [read, send] = [false, true];
    const viewer = machines.defineViewer({ read: () => read, send: () => send });
    const answers = (ctx: Ctx) => Promise.all([viewer.getOverview(ctx), viewer.countRowsByState(ctx, { machine: "job" }), viewer.listRows(ctx, { table: "jobs" }), viewer.findRow(ctx, { table: "jobs", id })]);
    expect(await t.run(answers)).toEqual([null, null, null, null]);
    // Reading is off, so sending is too, whatever its own check says.
    expect(await codeOf(t.run((ctx) => viewer.sendEvent(ctx, { machine: "job", id, event: { type: "FINISH" } })))).toBe("VIEWER_SEND_OFF");
    [read, send] = [true, false];
    expect((await t.run(answers)).every((answer) => answer !== null)).toBe(true);
    expect((await t.run((ctx) => viewer.getOverview(ctx)))!.send).toBe(false);
    expect(await codeOf(t.run((ctx) => viewer.sendEvent(ctx, { machine: "job", id, event: { type: "FINISH" } })))).toBe("VIEWER_SEND_OFF");
    expect(await codeOf(t.run((ctx) => viewer.createRow(ctx, { machine: "job", fields: { owner: "mia" }, event: { type: "SUBMIT" } })))).toBe("VIEWER_SEND_OFF");
    // With no send check at all, nobody can.
    const readOnly = machines.defineViewer({ read: () => true });
    expect((await t.run((ctx) => readOnly.getOverview(ctx)))!.send).toBe(false);
    expect(await codeOf(t.run((ctx) => readOnly.sendEvent(ctx, { machine: "job", id, event: { type: "FINISH" } })))).toBe("VIEWER_SEND_OFF");
    expect((await jobState(t, id)).kind).toBe("running");
  });

  test("the viewer's send goes past the role's check, runs the step as ever, and history says an operator did it", async () => {
    const t = initFixtureTest();
    const viewer = machines.defineViewer({ read: () => true, send: () => true });
    expect((await t.run((ctx) => viewer.getOverview(ctx)))!.send).toBe(true);
    // Nobody is signed in, so `create` and `send` refuse the owner's events. The operator's go through, as the owner's would.
    expect(await codeOf(t.run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })))).toBe("NOT_ALLOWED");
    const made = t.run((ctx) => viewer.createRow(ctx, { machine: "job", fields: { owner: "mia" }, event: { type: "SUBMIT" } }));
    expect(await made).toMatchObject({ status: "done", from: "start", to: "queued" });
    const id = (await created(made)) as GenericId<"jobs">;
    // A server event, without the internal ctx: its deadlines are set as ever.
    expect(await t.run((ctx) => viewer.sendEvent(ctx, { machine: "job", id, event: { type: "START" } }))).toEqual({ status: "done", from: "queued", to: "running", created: {} });
    expect(await timers(t, job, id)).toHaveLength(2);
    // What the state refuses, it refuses an operator too, and a payload is checked.
    expect(await t.run((ctx) => viewer.sendEvent(ctx, { machine: "job", id, event: { type: "CANCEL" } }))).toMatchObject({ status: "rejected", code: "NOT_ACCEPTED" });
    expect(await codeOf(t.run((ctx) => viewer.sendEvent(ctx, { machine: "job", id, event: { type: "HEARTBEAT" } })))).toBe("INVALID_EVENT");
    // A timer's event and another machine's aren't an operator's to send: the clock and the link send those.
    expect(await codeOf(t.run((ctx) => viewer.sendEvent(ctx, { machine: "job", id, event: { type: "TOO_LONG" } })))).toBe("INVALID_EVENT");
    const roomId = await created(t.run((ctx) => room.create(ctx, { name: "Lobby" }, { type: "OPEN", inside: 1 })));
    expect(await codeOf(t.run((ctx) => viewer.sendEvent(ctx, { machine: "room", id: roomId, event: { type: "GUEST_LEFT" } })))).toBe("INVALID_EVENT");
    expect((await history(t, "job", id)).map(({ kind, event, from, to, by }) => [kind, event, from, to, by])).toEqual([
      ["step", "SUBMIT", "start", "queued", "operator as owner"],
      ["step", "START", "queued", "running", "operator as server"],
    ]);
  });

  test("the overview relates the tables, counts and rows go by state, and a row comes with its survey, history, parent and children", async () => {
    const t = initFixtureTest();
    const viewer = machines.defineViewer({ read: () => true });
    const roomId = await created(t.run((ctx) => room.create(ctx, { name: "Lobby" }, { type: "OPEN", inside: 3 })));
    const guests: GenericId<"guests">[] = [];
    for (const name of ["Mia", "Sam", "Ali"]) guests.push(await created(t.run((ctx) => guest.create(ctx, { roomId, name }, { type: "ARRIVE" }))));
    await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    const overview = (await t.run((ctx) => viewer.getOverview(ctx)))!;
    expect(overview.machines).toEqual(machines.manifests);
    const table = (name: string) => overview.tables.find((item) => item.table === name)!;
    // A guest's roomId names the rooms table; a kit creates its parts, and their kitId says which.
    expect(table("guests")).toEqual({ table: "guests", machines: ["guest"], parent: { table: "rooms", field: "roomId" }, fields: [{ name: "roomId", type: "id", optional: false, table: "rooms" }, { name: "name", type: "string", optional: false }] }); // prettier-ignore
    expect(table("parts").parent).toEqual({ table: "kits", field: "kitId" });
    expect(table("rooms").parent).toBeNull();
    expect(table("lamps").machines).toEqual(["power", "color"]);
    expect(overview.details.guest.indexed).toBe(true);
    expect(overview.details.room).toEqual({ indexed: false, payloads: { OPEN: [{ name: "inside", type: "number", optional: false }], CLOSE: [], GUEST_LEFT: [] }, ids: { open: {}, closed: {} } });
    // Counted through the index on `state.kind`, each state up to the limit, and without one by a scan that says where it stopped.
    expect(await t.run((ctx) => viewer.countRowsByState(ctx, { machine: "guest" }))).toEqual({ counts: { inside: 2, left: 1, sentHome: 0 }, capped: false, limit: 500, indexed: true });
    expect(await t.run((ctx) => viewer.countRowsByState(ctx, { machine: "guest", limit: 1 }))).toEqual({ counts: { inside: 1, left: 1, sentHome: 0 }, capped: true, limit: 1, indexed: true });
    await startJob(t);
    await startJob(t);
    // A timer's index begins with `state.kind` too.
    expect(await t.run((ctx) => viewer.countRowsByState(ctx, { machine: "job" }))).toMatchObject({ counts: { queued: 0, running: 2 }, capped: false, indexed: true });
    for (let index = 0; index < 2; index++) await t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 1 }));
    expect(await t.run((ctx) => viewer.countRowsByState(ctx, { machine: "ping" }))).toMatchObject({ counts: { counting: 2, stopped: 0 }, capped: false, indexed: false });
    expect(await t.run((ctx) => viewer.countRowsByState(ctx, { machine: "ping", limit: 1 }))).toMatchObject({ counts: { counting: 1 }, capped: true, limit: 1 });
    // A state's rows, newest first: the row's own fields, its state, and when it entered it.
    const inside = (await t.run((ctx) => viewer.listRows(ctx, { table: "guests", machine: "guest", kind: "inside" })))!;
    expect(inside).toMatchObject({ more: false, capped: false, rows: [{ id: guests[2], fields: { name: "Ali" }, states: { guest: { kind: "inside", timers: [], since: expect.any(Number) } } }, { id: guests[1] }] });
    expect(await t.run((ctx) => viewer.listRows(ctx, { table: "guests", machine: "guest", kind: "inside", limit: 1 }))).toMatchObject({ more: true, rows: [{ id: guests[2] }] });
    const running = (await t.run((ctx) => viewer.listRows(ctx, { table: "jobs", machine: "job", kind: "running" })))!;
    expect(running.rows.map((row) => [row.fields, row.states.job.kind, row.states.job.timers.map((timer) => timer.event).sort()])).toEqual(Array(2).fill([{ owner: "mia" }, "running", ["STALLED", "TOO_LONG"]]));
    expect(await codeOf(t.run((ctx) => viewer.listRows(ctx, { table: "ledger" })))).toBe("NOT_FOUND");
    // One row: the doc, its survey (the guests are its senders), its history newest first, and its children through their index.
    const row = (await t.run((ctx) => viewer.findRow(ctx, { table: "rooms", id: roomId })))!;
    expect(row.doc).toMatchObject({ _id: roomId, name: "Lobby", state: { kind: "open", inside: 2, lastLeft: guests[0] } });
    expect(row.machines).toMatchObject([{ machine: "room", survey: { kind: "open", events: [{ event: "CLOSE" }, { event: "GUEST_LEFT", allowed: true }] }, historyMore: false }]);
    expect(row.machines[0].history.map(({ event, by }) => [event, by])).toEqual([["GUEST_LEFT", `guest:${guests[0]}`], ["OPEN", "anyone"]]); // prettier-ignore
    expect(row.parent).toBeNull();
    expect(row.children).toMatchObject([{ table: "guests", field: "roomId", more: false, capped: false }]);
    expect(row.children[0].rows.map((child) => [child.fields.name, child.states.guest.kind])).toEqual([["Ali", "inside"], ["Sam", "inside"], ["Mia", "left"]]); // prettier-ignore
    // As a page asks: a public query, which only reads.
    const child = (await t.query(makeFunctionReference<"query", { table: string; id: string }, typeof row | null>("fixtures/machines.fixture:viewerRow"), { table: "guests", id: guests[1] }))!;
    expect(child.parent).toMatchObject({ table: "rooms", id: roomId, fields: { name: "Lobby" }, states: { room: { kind: "open" } } });
    expect(await t.run((ctx) => viewer.findRow(ctx, { table: "guests", id: roomId }))).toBeNull();
  });
});

describe("the viewer's functions, registered", () => {
  const query = (name: string) => makeFunctionReference<"query", Record<string, unknown>, unknown>(`fixtures/machines.fixture:${name}`);
  const mutation = (name: string) => makeFunctionReference<"mutation", Record<string, unknown>, unknown>(`fixtures/machines.fixture:${name}`);
  afterEach(() => Object.assign(fixture.viewerChecks, { read: true, send: true }));

  test("viewer.defineFunctions() registers the reads as public queries, and sendEvent and createRow as public mutations, behind the app's checks", async () => {
    const names = ["viewerOverview", "viewerCounts", "viewerRows", "viewerRow", "viewerSend", "viewerCreate"] as const;
    expect(names.map((name) => kindOf(fixture[name]))).toEqual([...Array(4).fill("public query"), "public mutation", "public mutation"]);
    const t = initFixtureTest();
    const made = (await t.mutation(mutation("viewerCreate"), { machine: "job", fields: { owner: "mia" }, event: { type: "SUBMIT" } })) as { status: string; id: GenericId<"jobs"> };
    expect(made).toMatchObject({ status: "done", to: "queued" });
    expect(await t.mutation(mutation("viewerSend"), { machine: "job", id: made.id, event: { type: "START" } })).toMatchObject({ status: "done", to: "running" });
    expect(((await t.query(query("viewerOverview"), {})) as { machines: unknown }).machines).toEqual(machines.manifests);
    expect(await t.query(query("viewerCounts"), { machine: "job" })).toMatchObject({ counts: { queued: 0, running: 1 } });
    expect(await t.query(query("viewerRows"), { table: "jobs" })).toMatchObject({ rows: [{ id: made.id, states: { job: { kind: "running" } } }] });
    expect(await t.query(query("viewerRow"), { table: "jobs", id: made.id })).toMatchObject({ doc: { _id: made.id, owner: "mia" } });
    // The app's checks still decide: with sending off, send and create refuse, and with reading off, every read is null.
    fixture.viewerChecks.send = false;
    expect(await codeOf(t.mutation(mutation("viewerSend"), { machine: "job", id: made.id, event: { type: "FINISH" } }))).toBe("VIEWER_SEND_OFF");
    fixture.viewerChecks.read = false;
    expect(await t.query(query("viewerOverview"), {})).toBeNull();
  });

  test("an app's own query builder is the one its reads run through", async () => {
    const t = initFixtureTest();
    const before = fixture.ownQueryCalls.count;
    expect(await t.query(query("viewerOverviewOwn"), {})).toMatchObject({ send: true });
    expect(fixture.ownQueryCalls.count).toBe(before + 1);
  });
});

describe("the checks at definition and in the catalog", () => {
  const rest = [color, job, poll, room, guest, ping, kit, part, tester];

  test("every state field has exactly one machine, history and timers have their places, and a machine joins one catalog", () => {
    expect(thrown(() => defineMachines(schema, rest, builders))).toContain("lamps.powerState holds a state union, but no machine in the catalog is on it.");
    const rival = defineMachine(
      schema,
      {
        name: "rival",
        table: "lamps",
        field: "powerState",
        callers: { anyone: "" },
        events: { anyone: { INSTALL: {} } },
        states: { start: { on: { INSTALL: { to: "off" } } }, off: {}, on: {} },
      },
      { callers: { anyone: () => true } },
    );
    expect(thrown(() => defineMachines(schema, [power, rival, ...rest], builders))).toContain("lamps.powerState belongs to power and rival: a state field has one machine.");
    // A machine that keeps history needs the component, and machines with timers or ignore links the app's functions the library calls back.
    expect(thrown(() => defineMachines(schema, [power, ...rest], builders))).toContain("power keeps history, so install the stateMachines component and pass `component`");
    expect(thrown(() => defineMachines(schema, [power, ...rest], builders))).toContain("power, job, poll, room, guest, ping, kit, tester have timers or ignore links, which run through three of the app's functions");
    // The fixtures' catalog has them all already.
    expect(thrown(() => defineMachines(schema, [power, ...rest], builders))).toContain("power is already in a catalog");
  });

  test("machines on one row take the same start events from the same senders, however many transitions each has", () => {
    const colorStates = { white: {}, warm: {}, colored: {} };
    // Color born by the server's INSTALL, power by anyone's: a public create would throw halfway through the birth.
    const serverColor = defineMachine(schema, { name: "light", table: "lamps", field: "colorState", events: { server: { INSTALL: {} } }, states: { start: { on: { INSTALL: { to: "white" } } }, ...colorStates } }, {});
    expect(thrown(() => defineMachines(schema, [power, serverColor], builders))).toContain(
      "light and power share lamps, so their starts take the same events, from the same senders, with the same payloads.",
    );
    // A guarded list is still one start event.
    const listColor = defineMachine(
      schema,
      {
        name: "light",
        table: "lamps",
        field: "colorState",
        callers: { anyone: "" },
        guards: { warmFirst: "It starts white." },
        events: { anyone: { INSTALL: {} } },
        states: { start: { on: { INSTALL: [{ to: "warm", guard: "warmFirst" }, { to: "white" }] } }, ...colorStates },
      },
      { callers: { anyone: () => true }, guards: { warmFirst: () => false } },
    );
    expect(thrown(() => defineMachines(schema, [power, listColor], builders))).not.toContain("share lamps");
  });

  test("machines on one row declare the same payload for each start event, in any field order", () => {
    const lamp = (name: string, field: "powerState" | "colorState", kind: string, payload: Record<string, ReturnType<typeof v.number>>) =>
      defineMachine(
        schema,
        {
          name,
          table: "lamps",
          field,
          callers: { anyone: "" },
          events: { anyone: { INSTALL: payload } },
          states: { start: { on: { INSTALL: { to: kind } } }, ...(field === "powerState" ? { off: {}, on: {} } : { white: {}, warm: {}, colored: {} }) },
        } as never,
        { callers: { anyone: () => true } } as never,
      );
    const refusal = "light and mains share lamps, so their starts take the same events, from the same senders, with the same payloads.";
    const problems = (a: Record<string, ReturnType<typeof v.number>>, b: Record<string, ReturnType<typeof v.number>>) =>
      thrown(() => defineMachines(schema, [lamp("mains", "powerState", "off", a), lamp("light", "colorState", "white", b)], builders));
    // One create() event can't pass both: mains refuses `hue`, and light refuses the event without it.
    expect(problems({}, { hue: v.number() })).toContain(refusal);
    expect(problems({ hue: v.number(), watts: v.number() }, { watts: v.number(), hue: v.number() })).not.toContain(refusal);
  });

  test("start takes no timers: there's no row yet to keep them on", () => {
    expect(
      thrown(() =>
        defineMachine(
          tiny,
          {
            name: "thing",
            table: "things",
            callers: { anyone: "" },
            events: { anyone: { MAKE: {} } },
            // @ts-expect-error start takes no timers
            states: { start: { timers: { EXPIRE: { at: "lateAt", after: 1_000 } }, on: { MAKE: { to: "gone" } } }, here: {}, gone: {} },
          },
          { callers: { anyone: () => true } },
        ),
      ),
    ).toContain("`states.start` has timers");
  });

  test("names are plain and not reserved, and a role can't share a machine's name", () => {
    const named = (name: string, role: string, event: string) =>
      thrown(() =>
        defineMachine(
          tiny,
          { name, table: "things", callers: { [role]: "" }, events: { [role]: { [event]: {} } }, states: { start: { on: { [event]: { to: "here" } } }, here: {}, gone: {} } } as never,
          { callers: { [role]: () => true } } as never,
        ),
      );
    expect(named("server", "anyone", "MAKE")).toContain('"server" is reserved');
    expect(named("thing", "timer", "MAKE")).toContain('"timer" is reserved');
    expect(named("thing", "anyone", "start")).toContain('"start" is reserved');
    expect(named("thing", "anyone", "make-it")).toContain(`"make-it" isn't a plain name`);
    expect(named("my thing", "anyone", "MAKE")).toContain(`"my thing" isn't a plain name`);
    const things = defineSchema({ ...schema.tables, things: defineTable({ state: v.union(v.object({ kind: v.literal("here") })) }) });
    const thing = defineMachine(
      things,
      { name: "thing", table: "things", callers: { guest: "" }, events: { guest: { MAKE: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here: {} } },
      { callers: { guest: () => true } },
    );
    expect(thrown(() => defineMachines(things, [power, ...rest, thing], builders))).toContain(`thing's role "guest" is also a machine's name.`);
  });

  test("a payload field named `type`, a payload on a machine's event, two members with one kind, and an unguarded item before the end of a list are refused", () => {
    const states = { start: { on: { MAKE: { to: "here" } } }, here: { on: { DROP: { to: "gone" } } }, gone: {} };
    expect(defineThing({ events: { anyone: { MAKE: {}, DROP: { type: v.string() } } }, states })).toContain(
      `DROP's payload has a field named "type", which is the event's own: rename it.`,
    );
    // A link carries its event and `from`: the receiver reads the sender's row for the rest.
    expect(defineThing({ events: { anyone: { MAKE: {} }, other: { DROP: { why: v.string() } } }, states })).toContain(
      "DROP comes from the other machine: no payload, read its row by `from.id`.",
    );
    const twice = defineSchema({ things: defineTable({ state: v.union(v.object({ kind: v.literal("here") }), v.object({ kind: v.literal("here"), extra: v.number() })) }) });
    expect(
      thrown(() =>
        defineMachine(twice, { name: "thing", table: "things", callers: { anyone: "" }, events: { anyone: { MAKE: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here: {} } } as never, {
          callers: { anyone: () => true },
        } as never),
      ),
    ).toContain(`Two members of things.state's union have kind "here": each state has one.`);
    const list = { start: { on: { MAKE: { to: "here" } } }, here: { on: { DROP: [{ to: "gone" }, { to: "gone", guard: "ok" }] } }, gone: {} };
    expect(defineThing({ events: { anyone: { MAKE: {}, DROP: {} } }, guards: { ok: "" }, states: list }, { callers: { anyone: () => true }, guards: { ok: () => true } })).toContain(
      `"here" on DROP: item 1 has no guard, so the rest never run.`,
    );
  });

  test("`on: {}` and an empty list are refused, a start's too: the state would be a dead end that isn't final", () => {
    expect(defineThing({ states: { start: { on: { MAKE: { to: "here" } } }, here: { on: {} }, gone: {} } })).toContain(
      `"here" has \`on: {}\`: a final state, which takes no events, is written \`{}\`.`,
    );
    const events = { events: { anyone: { MAKE: {}, DROP: {} } } };
    expect(defineThing({ ...events, states: { start: { on: { MAKE: { to: "here" } } }, here: { on: { DROP: [] } }, gone: {} } })).toContain(`"here" on DROP is an empty list`);
    expect(defineThing({ states: { start: { on: { MAKE: [] } }, here: {}, gone: {} } })).toContain(`"start" on MAKE is an empty list`);
  });

  test("each link says what a refusal does, and a timer's transitions send with ignore", () => {
    const events = { events: { anyone: { MAKE: {} }, thing: { PING: {} } } };
    const code = { callers: { anyone: () => true }, links: { "thing.PING": () => [] } };
    const sending = (on: object) => ({
      states: { start: { on: { MAKE: { to: "here" } } }, here: { timers: { LATE: { at: "lateAt", after: 1_000 } }, on: { PING: { to: "gone" }, ...on } }, gone: {} },
      ...events,
    });
    expect(defineThing(sending({ LATE: { to: "gone", sends: [{ machine: "thing", event: "PING" }] } }), code)).toContain(
      `"here" on LATE sends PING to thing: say \`onRefused: "rollback"\` or \`"ignore"\`.`,
    );
    expect(defineThing(sending({ LATE: { to: "gone", sends: [{ machine: "thing", event: "PING", onRefused: "rollback" }] } }), code)).toContain(
      `"here" on LATE is a timer's: its link sends with \`onRefused: "ignore"\``,
    );
  });

  test("an `at` timer must name a required number field: an optional one is refused", () => {
    const loose = defineSchema({
      tasks: defineTable({ state: v.union(v.object({ kind: v.literal("waiting"), retryAt: v.optional(v.number()) }), v.object({ kind: v.literal("done") })) }),
    });
    const rules = {
      name: "task",
      table: "tasks",
      callers: { anyone: "" },
      events: { anyone: { MAKE: {} } },
      states: { start: { on: { MAKE: { to: "waiting" } } }, waiting: { timers: { DUE: { at: "retryAt" } }, on: { DUE: { to: "done" } } }, done: {} },
    };
    expect(thrown(() => defineMachine(loose, rules as never, { callers: { anyone: () => true } } as never))).toContain(
      `"waiting"'s timer DUE is at "retryAt", not a required number in its data.`,
    );
  });

  test("two timers in one state can't share an `at` field, with `after` or without: one would fire at the other's time", () => {
    const pairs = defineSchema({
      pairs: defineTable({ state: v.union(v.object({ kind: v.literal("waiting"), aBy: v.number(), bBy: v.number() }), v.object({ kind: v.literal("done") })) }),
    });
    const problems = (a: object, b: object) =>
      thrown(() =>
        defineMachine(
          pairs,
          {
            name: "pair",
            table: "pairs",
            callers: { anyone: "" },
            events: { anyone: { MAKE: {} } },
            states: { start: { on: { MAKE: { to: "waiting", effect: "make" } } }, waiting: { timers: { A: a, B: b }, on: { A: { to: "done" }, B: { to: "done" } } }, done: {} },
          } as never,
          { callers: { anyone: () => true }, effects: { make: async () => ({ kind: "waiting", aBy: 0, bBy: 0 }) } } as never,
        ),
      );
    const shared = `"waiting"'s timers A and B are both at "aBy": each timer needs its own field.`;
    expect(problems({ at: "aBy", after: 1_000 }, { at: "aBy", after: 5_000 })).toContain(shared);
    expect(problems({ at: "aBy" }, { at: "aBy" })).toContain(shared);
    expect(problems({ at: "aBy", after: 1_000 }, { at: "bBy", after: 5_000 })).toBe("");
  });
});

describe("state fields that aren't machines yet", () => {
  // An app moving one lifecycle at a time: things has its machine on
  // `state`, and renewals.state and things.refundState are state unions that
  // will be machines later.
  const renewalState = v.union(v.object({ kind: v.literal("pending") }), v.object({ kind: v.literal("paid"), paidAt: v.number() }));
  const adopting = defineSchema({
    things: defineTable({ label: v.string(), state: v.union(v.object({ kind: v.literal("here") }), v.object({ kind: v.literal("gone") })), refundState: renewalState }),
    renewals: defineTable({ memberId: v.string(), state: renewalState }),
  });
  const notMachines = ["renewals.state", "things.refundState"] as const;
  const makeThing = () =>
    defineMachine(
      adopting,
      {
        name: "thing",
        table: "things",
        history: false,
        callers: { anyone: "" },
        events: { anyone: { MAKE: {} } },
        states: { start: { on: { MAKE: { to: "here" } } }, here: {}, gone: {} },
      },
      { callers: { anyone: () => true } },
    );
  // A registered function's body, as convex-test runs it: the builder's guarded ctx.
  const body = <A>(fn: unknown, ctx: object, args: A) => (fn as { _handler: (ctx: object, args: A) => Promise<unknown> })._handler(ctx, args);

  test("a state field with no machine fails the load, unless notMachines lists it", () => {
    expect(thrown(() => defineMachines(adopting, [makeThing()], builders))).toContain("renewals.state holds a state union, but no machine in the catalog is on it.");
    expect(thrown(() => defineMachines(adopting, [makeThing()], { ...builders, notMachines }))).toBe("");
  });

  test("an entry that isn't a state field, or that a machine is on, fails the load", () => {
    const problems = thrown(() =>
      defineMachines(adopting, [makeThing()], {
        ...builders,
        notMachines: [
          "renewals.state",
          "things.refundState",
          // @ts-expect-error not a state field: the types take only the schema's
          "renewals.memberId",
          // @ts-expect-error not a table
          "members.state",
          // @ts-expect-error not "table.field"
          "renewals",
        ],
      }),
    );
    const notAField = (entry: string) =>
      `notMachines has "${entry}", which isn't a state field in the schema: name it "table.field", where the field is \`state\` or \`<name>State\` holding a union tagged with \`kind\`.`;
    for (const entry of ["renewals.memberId", "members.state", "renewals"]) expect(problems).toContain(notAField(entry));
    expect(thrown(() => defineMachines(adopting, [makeThing()], { ...builders, notMachines: [...notMachines, "things.state"] }))).toContain(
      "things.state is in notMachines, but thing is on it: take it off the list.",
    );
  });

  test("a field whose `kind` is any string is the app's, to the types as at runtime", async () => {
    const synced = defineSchema({ feeds: defineTable({ syncState: v.object({ kind: v.string() }), jobState: v.union(v.object({ kind: v.string() }), v.object({ kind: v.literal("idle") })) }) });
    const catalog = defineMachines(synced, [], builders);
    const t = convexTest(synced, modules);
    const sync = catalog.mutation({
      args: {},
      handler: async (ctx) => {
        const id = await ctx.db.insert("feeds", { syncState: { kind: "new" }, jobState: { kind: "idle" } });
        await ctx.db.patch("feeds", id, { syncState: { kind: "synced" } });
        await ctx.db.replace("feeds", id, { syncState: { kind: "new" }, jobState: { kind: "idle" } });
        await ctx.db.delete("feeds", id);
      },
    });
    await t.run((ctx) => body(sync, ctx, {}));
  });

  test("the catalog's builders write a field on the list, types and runtime, and still guard the machines'", async () => {
    const catalog = defineMachines(adopting, [makeThing()], { ...builders, notMachines });
    const t = convexTest(adopting, modules);
    const renew = catalog.mutation({
      args: { memberId: v.string() },
      handler: async (ctx, { memberId }) => {
        const id = await ctx.db.insert("renewals", { memberId, state: { kind: "pending" } });
        await ctx.db.patch("renewals", id, { state: { kind: "paid", paidAt: 1 } });
        await ctx.db.replace("renewals", id, { memberId, state: { kind: "paid", paidAt: 2 } });
        return id;
      },
    });
    const id = (await t.run((ctx) => body(renew, ctx, { memberId: "mia" }))) as GenericId<"renewals">;
    expect(await t.run(async (ctx) => (await ctx.db.get("renewals", id))!.state)).toEqual({ kind: "paid", paidAt: 2 });
    const remove = catalog.mutation({ args: { id: v.id("renewals") }, handler: async (ctx, { id }) => await ctx.db.delete("renewals", id) });
    await t.run((ctx) => body(remove, ctx, { id }));
    expect(await t.run((ctx) => ctx.db.get("renewals", id))).toBeNull();

    // A machine's state is still the machine's.
    const sneak = catalog.mutation({
      args: { id: v.id("things") },
      // @ts-expect-error things.state belongs to a machine
      handler: async (ctx, { id }) => await ctx.db.patch("things", id, { state: { kind: "gone" } }),
    });
    const thing = await t.run((ctx) => ctx.db.insert("things", { label: "x", state: { kind: "here" }, refundState: { kind: "pending" } }));
    expect(await codeOf(t.run((ctx) => body(sneak, ctx, { id: thing })))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
  });

  test("on a machine's own table, create takes a field on the list through a cast, and refuses a machine's", async () => {
    const thing = makeThing();
    defineMachines(adopting, [thing], { ...builders, notMachines });
    const t = convexTest(adopting, modules);
    // @ts-expect-error create's types can't tell a field on the list from another machine's, so they leave it out
    const typed = (ctx: Ctx) => thing.create(ctx, { label: "x", refundState: { kind: "pending" } }, { type: "MAKE" });
    expect(typed).toBeTypeOf("function");
    const fields = { label: "x", refundState: { kind: "pending" } } as { label: string };
    const id = await created(t.run((ctx) => thing.create(ctx, fields, { type: "MAKE" })));
    expect(await t.run((ctx) => ctx.db.get("things", id))).toMatchObject({ label: "x", state: { kind: "here" }, refundState: { kind: "pending" } });
    expect(await codeOf(t.run((ctx) => thing.create(ctx, { ...fields, state: { kind: "gone" } } as typeof fields, { type: "MAKE" })))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
  });

  test("off the list, a state field is a machine's to the types", () => {
    // The guarded db's type with and without the list, as the builders give it.
    type DM = DataModelFromSchemaDefinition<typeof adopting>;
    const check = (db: AppCtx<DM>["db"], free: AppCtx<DM, "renewals.state">["db"], id: GenericId<"renewals">) => [
      // @ts-expect-error renewals.state is a state field, so without the list it's a machine's
      db.patch("renewals", id, { state: { kind: "pending" } }),
      // @ts-expect-error and its rows are born by an event
      db.insert("renewals", { memberId: "mia", state: { kind: "pending" } }),
      free.patch("renewals", id, { state: { kind: "pending" } }),
      free.insert("renewals", { memberId: "mia", state: { kind: "pending" } }),
    ];
    expect(check).toBeTypeOf("function");
  });

  test("an optional field doesn't make a plain table a machine's to the types", () => {
    // An optional field once read as `undefined` among a table's state fields, which isn't never.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- only its types are checked
    const tables = defineSchema({
      requests: defineTable({ at: v.number(), nearby: v.optional(v.boolean()) }),
      things: defineTable({ label: v.optional(v.string()), state: v.union(v.object({ kind: v.literal("here") })) }),
    });
    type DM = DataModelFromSchemaDefinition<typeof tables>;
    const check = (db: AppCtx<DM>["db"], request: GenericId<"requests">, thing: GenericId<"things">) => [
      db.insert("requests", { at: 1, nearby: true }),
      db.replace("requests", request, { at: 2 }),
      db.delete("requests", request),
      db.patch("things", thing, { label: "x" }),
      // @ts-expect-error things is still a machine's
      db.insert("things", { state: { kind: "here" } }),
    ];
    expect(check).toBeTypeOf("function");
  });
});

describe("descriptions", () => {
  // A light that dims itself: a description on the machine, its states, a
  // timer, and its transitions, the first of a list left bare.
  const lights = defineSchema({
    lights: defineTable({ state: v.union(v.object({ kind: v.literal("off") }), v.object({ kind: v.literal("on"), offAt: v.number() })) }).index("by_state_offAt", ["state.kind", "state.offAt"]),
  });
  const light = defineMachine(
    lights,
    {
      name: "light",
      table: "lights",
      description: "A hallway light that switches itself off.",
      callers: { anyone: "Anyone can." },
      guards: { daylight: "It's dark out." },
      events: { anyone: { FIT: {}, SWITCH: {} } },
      states: {
        start: { on: { FIT: { to: "off", description: "An electrician fits it, switched off." } } },
        off: { description: "Dark, until someone switches it on.", on: { SWITCH: [{ guard: "daylight" }, { to: "on", description: "After dark, someone wants to see the hallway." }] } },
        on: {
          description: "Lit; it goes off by itself after an hour.",
          timers: { DIM: { at: "offAt", after: 3_600_000, description: "An hour has passed since it came on." } },
          on: { DIM: { to: "off", description: "Nobody needed it that long: it saves power." }, SWITCH: { to: "off", description: "  " } },
        },
      },
    },
    { callers: { anyone: () => true }, guards: { daylight: () => true } },
  );

  test("the manifest carries each one, and leaves them out where the rules have none", () => {
    const { manifest } = light;
    expect(manifest.description).toBe("A hallway light that switches itself off.");
    expect(manifest.states).toEqual([
      { kind: "off", description: "Dark, until someone switches it on.", data: [], fields: [], final: false, timers: [] },
      {
        ...{ kind: "on", description: "Lit; it goes off by itself after an hour.", data: ["offAt"], fields: [{ name: "offAt", type: "number", optional: false }], final: false },
        timers: [{ event: "DIM", at: "offAt", after: 3_600_000, description: "An hour has passed since it came on." }],
      },
    ]);
    expect(manifest.transitions.map(({ from, event, description }) => [from, event, description])).toEqual([
      ["start", "FIT", "An electrician fits it, switched off."],
      ["off", "SWITCH", undefined],
      ["off", "SWITCH", "After dark, someone wants to see the hallway."],
      ["on", "DIM", "Nobody needed it that long: it saves power."],
      ["on", "SWITCH", "  "],
    ]);
    // A machine without them has the manifest it always had: no `description` keys at all.
    expect(JSON.stringify(room.manifest)).not.toContain("description");
    expect(thrown(() => ((light.manifest.states[0] as { description?: string }).description = "lit"))).toMatch(/read.only/);
  });

  test("each event's payload has its fields' types, as TypeScript writes them, beside the names it always had", () => {
    const plain = defineSchema({ lights: defineTable({ state: v.union(v.object({ kind: v.literal("off") }), v.object({ kind: v.literal("on") })) }) });
    const typed = defineMachine(
      plain,
      {
        name: "light",
        table: "lights",
        events: { server: { FIT: { by: v.string(), at: v.optional(v.number()), lamp: v.id("lights"), mode: v.union(v.literal("warm"), v.literal("cold")), tags: v.array(v.string()) }, SWITCH: {} } },
        states: { start: { on: { FIT: { to: "off" } } }, off: { on: { SWITCH: { to: "on" } } }, on: { on: { SWITCH: { to: "off" } } } },
      },
      {},
    );
    expect(typed.manifest.events).toEqual([
      {
        ...{ type: "FIT", from: "server", fields: ["by", "at?", "lamp", "mode", "tags"] },
        payload: [
          { name: "by", type: "string", optional: false },
          { name: "at", type: "number", optional: true },
          { name: "lamp", type: 'Id<"lights">', optional: false },
          { name: "mode", type: '"warm" | "cold"', optional: false },
          { name: "tags", type: "string[]", optional: false },
        ],
      },
      { type: "SWITCH", from: "server", fields: [], payload: [] },
    ]);
  });

  test("listMissingDescriptions lists every machine, state, timer and transition with none, and a blank one counts as none", () => {
    expect(listMissingDescriptions([light.manifest])).toEqual(["light: off on SWITCH (1 of 2)", "light: on on SWITCH"]);
    expect(listMissingDescriptions([poll.manifest, light.manifest])).toEqual([
      ...["poll: the machine", "poll: state watching", "poll: watching's timer TICK", "poll: state stopped"],
      ...["poll: start on WATCH", "poll: watching on TICK (1 of 2)", "poll: watching on TICK (2 of 2)", "poll: watching on STOP"],
      ...["light: off on SWITCH (1 of 2)", "light: on on SWITCH"],
    ]);
    expect(listMissingDescriptions([])).toEqual([]);
  });

  test("start isn't a state, so it has none, and a description is a string", () => {
    const off = { off: {}, on: {} };
    const define = (rules: object) => thrown(() => defineMachine(lights, { name: "lamp", table: "lights", events: { server: { FIT: {} } }, ...rules } as never, {} as never));
    expect(define({ states: { start: { description: "Born.", on: { FIT: { to: "off" } } }, ...off } })).toContain("`start` isn't a state, so it has no description");
    expect(define({ description: 3, states: { start: { on: { FIT: { to: "off" } } }, ...off } })).toContain("A description is 3: write it as a sentence, a string.");
    expect(define({ states: { start: { on: { FIT: { to: "off", description: ["no"] } } }, ...off } })).toContain('A description is ["no"]');
    expect(() =>
      defineMachine(
        lights,
        // @ts-expect-error start isn't a state: describe its transitions instead
        { name: "lamp", table: "lights", events: { server: { FIT: {} } }, states: { start: { description: "Born.", on: { FIT: { to: "off" } } }, off: {}, on: {} } },
        {},
      ),
    ).toThrow();
  });

  test("a state's description is a note beside it, and the transitions' are in words under the diagram", () => {
    const diagram = drawStateDiagram(light.manifest);
    // A block note keeps the `;` that a one-line note or a label would cut at.
    expect(diagram).toContain(["  note right of on", "Lit; it goes off by itself after an", "hour.", "  end note"].join("\n"));
    expect(diagram).toContain("  on --> off : DIM after 1 hour\n");
    expect(diagram).not.toContain("Nobody needed it");
    expect(drawStateDiagram(room.manifest)).not.toContain("note");
    expect(explainTransitions(light.manifest).split("\n")).toEqual([
      "How a row is born:",
      "",
      "- `FIT (anyone)` → `off`. An electrician fits it, switched off.",
      "",
      "From `off`:",
      "",
      "- `SWITCH (anyone)` [1. daylight] stays put",
      "- `SWITCH (anyone)` [else] → `on`. After dark, someone wants to see the hallway.",
      "",
      "From `on`:",
      "",
      "- The clock sends `DIM` after 1 hour. An hour has passed since it came on.",
      "- `DIM after 1 hour` → `off`. Nobody needed it that long: it saves power.",
      "- `SWITCH (anyone)` → `off`",
    ]);
  });
});

describe("diagrams", () => {
  test("a state diagram draws how a row is born, who sends each event with its payload's fields, each link with its policy, and a list in its order", () => {
    expect(drawStateDiagram(room.manifest)).toContain("open --> closed : CLOSE (anyone) / close, sends ROOM_CLOSED to guest (ignore)");
    expect(drawStateDiagram(room.manifest)).toContain("open --> open : GUEST_LEFT from guest / countOut");
    const jobs = drawStateDiagram(job.manifest);
    expect(jobs).toContain("[*] --> waiting : SUBMIT(retryAt?) (owner) [1. later] / wait");
    expect(jobs).toContain("[*] --> queued : SUBMIT(retryAt?) (owner) [else]");
    expect(jobs).toContain("running --> waiting : STALLED at deadline [1. retriesLeft] / backOff");
    expect(jobs).toContain("running --> failed : STALLED at deadline [else] / giveUp");
    expect(jobs).toContain("running --> running : HEARTBEAT(note) (server) / beat");
    // A fragment spread into two states is two edges: the diagram draws what runs.
    expect(jobs).toContain("queued --> failed : CANCEL (owner) / cancel");
    expect(jobs).toContain("waiting --> failed : CANCEL (owner) / cancel");
    // An effect may create several rows, and a stay-put timer fires again.
    expect(drawStateDiagram(kit.manifest)).toContain("open --> built : BUILD(count, retry) (anyone) / build, creates 1+ part by MADE");
    expect(drawStateDiagram(poll.manifest)).toContain("watching --> watching : TICK after 1 second [1. more] / tick");
    expect(drawStateDiagram(poll.manifest)).toContain("watching --> stopped : TICK after 1 second [else]");
  });

  test("optional state data draws with `?`, and machines on one row are drawn born together", () => {
    expect(drawStateDiagram(room.manifest)).toContain("open : inside, lastLeft?");
    expect(drawStateDiagram(power.manifest, machines.manifests)).toContain("[*] --> off : INSTALL (anyone), born with color");
    expect(drawStateDiagram(color.manifest, machines.manifests)).toContain("[*] --> white : INSTALL (anyone), born with power");
  });

  test("the linked diagram is an overview: every machine as a box, with its links and creates", () => {
    expect(drawLinkedDiagram([room.manifest, guest.manifest, kit.manifest, part.manifest]).split("\n")).toEqual([
      "flowchart LR",
      `  room["room<br/>rooms.state"]`,
      `  guest["guest<br/>guests.state"]`,
      `  kit["kit<br/>kits.state"]`,
      `  part["part<br/>parts.state"]`,
      `  room -.->|"ROOM_CLOSED (ignore)"| guest`,
      `  guest -.->|"GUEST_LEFT (ignore)"| room`,
      `  kit -->|"creates 1+ by MADE"| part`,
      `  kit -.->|"MADE (rollback)"| part`,
    ]);
  });

  test("durations read as people say them", () => {
    expect([20_000, 1_209_600_000, 90_000, 3_600_000, 1_500].map(formatDuration)).toEqual(["20 seconds", "14 days", "90 seconds", "1 hour", "1500 ms"]);
  });
});

describe("jobs", () => {
  const recordJobNote = makeFunctionReference<"mutation", { note: string }, null>("fixtures/machines.fixture:recordJobNote");
  const countLedger = makeFunctionReference<"query", Record<string, never>, number>("fixtures/machines.fixture:countLedger");
  const setExpiredDue = makeFunctionReference<"mutation", { id: GenericId<"testers">; dueAt: number }, null>("fixtures/machines.fixture:setExpiredDue");
  const pokeCatchingError = makeFunctionReference<"mutation", { id: GenericId<"testers"> }, string>("fixtures/machines.fixture:pokeCatchingError");
  const viewerSend = makeFunctionReference<"mutation", { machine: string; id: string; event: { type: string } }, unknown>("fixtures/machines.fixture:viewerSend");
  const viewerCreate = makeFunctionReference<"mutation", { machine: string; fields: { name: string }; event: { type: string; dueAt: number } }, unknown>("fixtures/machines.fixture:viewerCreate");

  test("start and step jobs run with full ctx (runMutation, runQuery, guarded db), and draw on the diagram", async () => {
    const t = initFixtureTest();
    const calls: { kind: string; id: string; stateKind?: string; nextKind: string; eventType: string; from?: unknown; count: number }[] = [];
    vi.spyOn(probe, "startJob").mockImplementation(async (ctx, args) => {
      const c = ctx as Ctx;
      const a = args as { id: GenericId<"testers">; row: { name: string; state: { kind: string; n: number } }; state: undefined; next: { kind: string; n: number }; event: { type: string }; from: undefined };
      const count = await c.runQuery(countLedger, {});
      await c.runMutation(recordJobNote, { note: `born:${a.row.name}` });
      calls.push({ kind: "start", id: a.id, stateKind: a.state, nextKind: a.next.kind, eventType: a.event.type, from: a.from, count });
    });
    vi.spyOn(probe, "job").mockImplementation(async (ctx, args) => {
      const c = ctx as Ctx;
      const a = args as { id: GenericId<"testers">; row: { name: string; state: { kind: string; n: number } }; state: { kind: string; n: number }; next: { kind: string; n: number }; event: { type: string }; from?: unknown };
      const count = await c.runQuery(countLedger, {});
      await c.runMutation(recordJobNote, { note: `step:${a.event.type}:${a.state.n}->${a.next.n}` });
      // Plain non-state fields may be patched (e.g. storing a Workpool workId).
      await c.db.patch("testers", a.id, { name: `${a.row.name}-job` });
      calls.push({ kind: "step", id: a.id, stateKind: a.state.kind, nextKind: a.next.kind, eventType: a.event.type, from: a.from, count });
    });

    const [id] = await makeTesters(t, 1);
    await poke(t, id);

    expect(calls).toEqual([
      { kind: "start", id, stateKind: undefined, nextKind: "idle", eventType: "MAKE", from: undefined, count: 0 },
      { kind: "step", id, stateKind: "idle", nextKind: "idle", eventType: "POKE", from: undefined, count: 1 },
    ]);
    expect(await ledger(t)).toEqual(["born:t0", "step:POKE:0->1"]);
    expect(await t.run(async (ctx) => (await ctx.db.get("testers", id))!.name)).toBe("t0-job");
    expect(drawStateDiagram(tester.manifest)).toContain("idle --> idle : POKE (anyone) [ok] / poke, starts job afterStep");
    expect(drawStateDiagram(tester.manifest)).toContain("[*] --> idle : MAKE(dueAt) (anyone) / make, starts job onBorn");
  });

  test("a job still enforces the write guard and blocks re-entrant sends, and a throw rolls back even if caught", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);

    // Guarded db refuses direct state writes inside a job.
    vi.spyOn(probe, "job").mockImplementationOnce(async (ctx) => {
      await (ctx as Ctx).db.patch("testers", id, { state: { kind: "done", n: 99 } });
    });
    expect(await codeOf(poke(t, id))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 0 });

    // Re-entrant send on the same ctx is refused as CONCURRENT_SEND.
    vi.spyOn(probe, "job").mockImplementationOnce(async (ctx) => {
      await tester.send(ctx as Ctx, id, { type: "STOP" });
    });
    expect(await codeOf(poke(t, id))).toBe("CONCURRENT_SEND");
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 0 });

    // Throwing inside a job rolls back the whole mutation (state + nested component writes) even if the handler caught send().
    vi.spyOn(probe, "job").mockImplementationOnce(async (ctx) => {
      await (ctx as Ctx).runMutation(recordJobNote, { note: "should-roll-back" });
      throw new Error("Workpool enqueue failed");
    });
    await expect(t.mutation(pokeCatchingError, { id })).rejects.toThrow("Workpool enqueue failed");
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 0 });
    expect(await ledger(t)).toEqual([]);
  });

  test("refused steps and failed rollback links never run jobs; committed ignore links flush their jobs at the outer step", async () => {
    const t = initFixtureTest();
    const [a, b, c] = await makeTesters(t, 3);
    // Stop c so any ECHO sent to it is refused.
    await t.run((ctx) => tester.send(ctx, c, { type: "STOP" }));

    const seen: { id: string; event: string; from?: unknown; nNow: number }[] = [];
    vi.spyOn(probe, "job").mockImplementation(async (_ctx, args) => {
      const item = args as { id: string; row: { state: { n: number } }; event: { type: string }; from?: unknown };
      seen.push({ id: item.id, event: item.event.type, from: item.from, nNow: item.row.state.n });
    });

    // Refused step (guard blocked) never runs jobs.
    vi.spyOn(probe, "ok").mockResolvedValueOnce(false);
    expect(await t.run((ctx) => tester.trySend(ctx, a, { type: "POKE" }))).toMatchObject({ status: "rejected", code: "GUARD_BLOCKED" });
    expect(seen).toEqual([]);

    // Rollback link refused (a -> c): neither a's nor c's job runs.
    vi.spyOn(probe, "targets").mockReturnValueOnce([c]);
    expect(await codeOf(t.run((ctx) => tester.send(ctx, a, { type: "PUSH" })))).toBe("LINK_REFUSED");
    expect(seen).toEqual([]);
    expect(await testerState(t, a)).toMatchObject({ n: 0 });

    // Ignore links (a -> b succeeds, a -> c refuses): a's job and b's forwarded job both flush at the outer step, c's does not.
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? [b, c] : []));
    await t.run((ctx) => tester.send(ctx, a, { type: "PING" }));
    expect(seen).toEqual([
      { id: a, event: "PING", from: undefined, nNow: 1 },
      { id: b, event: "ECHO", from: { machine: "tester", id: a }, nNow: 10 },
    ]);

    // Ignore branch whose own rollback link fails (a -ignore-> b -rollback-> c): b's job is discarded, only a's job runs.
    seen.length = 0;
    vi.spyOn(probe, "targets").mockImplementation(({ id }) => (id === a ? [b] : id === b ? [c] : []));
    await t.run((ctx) => tester.send(ctx, a, { type: "PING" }));
    expect(seen).toEqual([{ id: a, event: "PING", from: undefined, nNow: 2 }]);
    expect(await testerState(t, b)).toMatchObject({ n: 10 });
    // A link resolver mutating an ArrayBuffer in `next` can't corrupt the `next` snapshot seen by queued jobs.
    const bytes = new ArrayBuffer(1);
    new Uint8Array(bytes)[0] = 1;
    vi.spyOn(probe, "poke").mockImplementationOnce(async (_ctx, { state }) => ({ ...state, n: state.n + 1, data: bytes }));
    vi.spyOn(probe, "targets").mockImplementationOnce((args) => {
      const next = (args as unknown as { next: { data: ArrayBuffer } }).next;
      new Uint8Array(next.data)[0] = 9;
      return [];
    });
    let jobByte = -1;
    vi.spyOn(probe, "job").mockImplementationOnce(async (_ctx, args) => {
      jobByte = new Uint8Array((args as { next: { data: ArrayBuffer } }).next.data)[0];
    });
    await t.run((ctx) => tester.send(ctx, a, { type: "PING" }));
    expect(jobByte).toBe(1);
  });

  test("timer deliveries flush jobs when valid, skip them on STILL_DUE, and retry when a job throws", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);
    const seen: string[] = [];

    // A timer transition that leaves its deadline in the past throws STILL_DUE before flushing jobs.
    vi.spyOn(probe, "due").mockImplementationOnce(async (_ctx, { state }) => ({ ...state, n: state.n + 1 }));
    vi.spyOn(probe, "job").mockImplementation(async (_ctx, args) => {
      seen.push((args as { event: { type: string } }).event.type);
    });
    await advanceTime(t, 60_000);
    expect(seen).toEqual([]);
    expect(await failing(t)).toHaveLength(1);

    // A job whose runMutation restores an expired deadline on the same state is caught by STILL_DUE too.
    vi.spyOn(probe, "job").mockImplementationOnce(async (ctx) => {
      await (ctx as Ctx).runMutation(setExpiredDue, { id, dueAt: Date.now() - 1 });
    });
    await t.mutation(retryFailingTimers, { machine: "tester" });
    await advanceTime(t, 0);
    expect(await testerState(t, id)).toMatchObject({ n: 0 });
    expect(await failing(t)).toMatchObject([{ error: expect.stringMatching(/still idle with dueAt in the past/) }]);

    // Fix the timer step, but make the job throw once: the timer step rolls back and records the failure.
    vi.spyOn(probe, "job").mockRejectedValueOnce(new Error("enqueue boom"));
    await t.mutation(retryFailingTimers, { machine: "tester" });
    await advanceTime(t, 0);
    expect(await testerState(t, id)).toMatchObject({ n: 0 });
    expect(await failing(t)).toMatchObject([{ error: "enqueue boom" }]);

    // On retry, the timer step and its job succeed together.
    await t.mutation(retryFailingTimers, { machine: "tester" });
    await advanceTime(t, 0);
    expect(await testerState(t, id)).toMatchObject({ n: 1 });
    expect(seen).toEqual(["DUE"]);
    expect(await failing(t)).toEqual([]);
  });

  test("viewer createRow and sendEvent flush jobs too", async () => {
    const t = initFixtureTest();
    const seen: string[] = [];
    vi.spyOn(probe, "startJob").mockImplementation(async (_ctx, args) => {
      seen.push(`start:${(args as { event: { type: string } }).event.type}`);
    });
    vi.spyOn(probe, "job").mockImplementation(async (_ctx, args) => {
      seen.push(`step:${(args as { event: { type: string } }).event.type}`);
    });
    const made = (await t.mutation(viewerCreate, { machine: "tester", fields: { name: "v0" }, event: { type: "MAKE", dueAt: Date.now() + 60_000 } })) as { status: string; id: string };
    expect(made.status).toBe("done");
    await t.mutation(viewerSend, { machine: "tester", id: made.id, event: { type: "POKE" } });
    expect(seen).toEqual(["start:MAKE", "step:POKE"]);
  });

  test("multiple jobs on one transition, shared tables, and creates flush in order and drop on failure", async () => {
    const orderSchema = defineSchema({
      orders: defineTable({
        tag: v.string(),
        aState: v.union(v.object({ kind: v.literal("open"), opId: v.string() }), v.object({ kind: v.literal("done") })),
        bState: v.union(v.object({ kind: v.literal("open") })),
      }),
      children: defineTable({
        parentId: v.id("orders"),
        state: v.union(v.object({ kind: v.literal("born"), opId: v.string() })),
      }),
    });
    const log: string[] = [];
    let failParent = false;
    const child = defineMachine(
      orderSchema,
      {
        name: "child",
        table: "children",
        history: false,
        events: { a: { SPAWN: {} } },
        states: {
          start: { on: { SPAWN: { to: "born", effect: "make", job: "runChild" } } },
          born: {},
        },
      },
      {
        effects: { make: async () => ({ kind: "born", opId: "c1" }) },
        jobs: {
          runChild: async (_ctx, { id, state, next, from }) => {
            expect(state).toBeUndefined();
            log.push(`child:${id}:${next.opId}:from-${from.machine}`);
          },
        },
      },
    );
    const a = defineMachine(
      orderSchema,
      {
        name: "a",
        table: "orders",
        field: "aState",
        history: false,
        callers: { anyone: "" },
        events: { anyone: { CREATE: {}, GO: {} } },
        states: {
          start: { on: { CREATE: { to: "open", effect: "init", job: ["first", "second"] } } },
          open: { on: { GO: { to: "done", effect: "go", creates: { machine: "child", event: "SPAWN" }, job: "afterGo" } } },
          done: {},
        },
      },
      {
        callers: { anyone: () => true },
        effects: {
          init: async () => ({ kind: "open", opId: "op1" }),
          go: async (_ctx, { id, create }) => {
            await create(child, { parentId: id }, { type: "SPAWN" });
            if (failParent) throw new Error("parent failed after create");
            return { kind: "done" };
          },
        },
        jobs: {
          first: async (_ctx, { next }) => {
            log.push(`a:first:${next.opId}`);
          },
          second: async (_ctx, { next }) => {
            log.push(`a:second:${next.opId}`);
          },
          afterGo: async () => {
            log.push("a:afterGo");
          },
        },
      },
    );
    const b = defineMachine(
      orderSchema,
      {
        name: "b",
        table: "orders",
        field: "bState",
        history: false,
        callers: { anyone: "" },
        events: { anyone: { CREATE: {} } },
        states: {
          start: { on: { CREATE: { to: "open", job: "bBorn" } } },
          open: {},
        },
      },
      {
        callers: { anyone: () => true },
        jobs: {
          bBorn: async () => {
            log.push("b:born");
          },
        },
      },
    );
    defineMachines(orderSchema, [a, b, child]);
    const t = convexTest(orderSchema, modules);

    const { id } = await t.run((ctx) => a.create(ctx, { tag: "x" }, { type: "CREATE" }));
    expect(log).toEqual(["a:first:op1", "a:second:op1", "b:born"]);

    // If the parent's effect throws after creating the child, neither child's nor parent's job runs.
    log.length = 0;
    failParent = true;
    await expect(t.run((ctx) => a.send(ctx, id, { type: "GO" }))).rejects.toThrow("parent failed after create");
    expect(log).toEqual([]);

    // When the parent succeeds, child's start job and parent's job both flush in order.
    failParent = false;
    const res = await t.run((ctx) => a.send(ctx, id, { type: "GO" }));
    const childId = res.created.children![0];
    expect(log).toEqual([`child:${childId}:c1:from-a`, "a:afterGo"]);
  });

  test("load-time and type checks reject missing, empty, duplicate, invalid, or prototype job names", () => {
    const start = (rule: object) => ({ states: { start: { on: { MAKE: { to: "gone", ...rule } } }, here: {}, gone: {} } });
    expect(defineThing(start({ job: "charge" }))).toContain('Job "charge" has no code in `jobs`.');
    expect(defineThing(start({ job: "constructor" }), { callers: { anyone: () => true }, jobs: {} })).toContain('Job "constructor" has no code in `jobs`.');
    expect(defineThing(start({ job: "charge" }), { callers: { anyone: () => true }, jobs: null })).toContain('Job "charge" has no code in `jobs`.');
    expect(defineThing(start({ job: "charge" }), { callers: { anyone: () => true }, jobs: { charge: true } })).toContain('Job "charge" has no code in `jobs`.');
    expect(defineThing(start({ job: "constructor" }), { callers: { anyone: () => true }, jobs: { constructor: () => {} } })).toBe("");
    expect(defineThing(start({ job: [] }))).toContain('has an empty `job` list');
    expect(defineThing(start({ job: "" }))).toContain('has job ""');
    expect(defineThing(start({ job: "bad-name" }))).toContain('has job "bad-name"');
    expect(defineThing(start({ job: ["a", "a"] }), { callers: { anyone: () => true }, jobs: { a: () => {} } })).toContain('lists job "a" twice');

    expect(() =>
      defineMachine(
        tiny,
        {
          name: "thing",
          table: "things",
          callers: { anyone: "" },
          events: { anyone: { MAKE: {} } },
          // @ts-expect-error an empty job list runs nothing
          states: { start: { on: { MAKE: { to: "gone", job: [] } } }, here: {}, gone: {} },
        },
        { callers: { anyone: () => true } },
      ),
    ).toThrow();
  });
});

describe("GuardCtx runQuery", () => {
  const countLedger = makeFunctionReference<"query", Record<string, never>, number>("fixtures/machines.fixture:countLedger");
  const inspectTesterQuery = makeFunctionReference<"query", { id: GenericId<"testers"> }, { kind: string; events: { event: string; allowed: boolean | string; code?: string }[] } | null>(
    "fixtures/machines.fixture:inspectTesterQuery",
  );
  const inspectTesterMutation = makeFunctionReference<"mutation", { id: GenericId<"testers"> }, { kind: string; events: { event: string; allowed: boolean | string; code?: string }[] } | null>(
    "fixtures/machines.fixture:inspectTesterMutation",
  );
  const surveyTesterQuery = makeFunctionReference<"query", { id: GenericId<"testers"> }, { kind: string; events: { event: string; allowed: boolean | string; code?: string }[] } | null>(
    "fixtures/machines.fixture:surveyTesterQuery",
  );
  const surveyTesterMutation = makeFunctionReference<"mutation", { id: GenericId<"testers"> }, { kind: string; events: { event: string; allowed: boolean | string; code?: string }[] } | null>(
    "fixtures/machines.fixture:surveyTesterMutation",
  );
  const viewerOverview = makeFunctionReference<"query", Record<string, never>, { send: boolean } | null>("fixtures/machines.fixture:viewerOverview");
  const viewerRow = makeFunctionReference<"query", { table: string; id: string }, { doc: unknown } | null>("fixtures/machines.fixture:viewerRow");
  const viewerSend = makeFunctionReference<"mutation", { machine: string; id: string; event: { type: string } }, { status: string; to?: string }>("fixtures/machines.fixture:viewerSend");
  const viewerCreate = makeFunctionReference<"mutation", { machine: string; fields: { name: string }; event: { type: string; dueAt: number } }, { status: string; to?: string }>(
    "fixtures/machines.fixture:viewerCreate",
  );

  function assertReadOnlyGuardCtx(ctx: unknown) {
    const g = ctx as Record<string, unknown> & { db: Record<string, unknown> };
    expect(Object.keys(g).sort()).toEqual(["auth", "db", "runQuery"]);
    expect("runMutation" in g).toBe(false);
    expect("scheduler" in g).toBe(false);
    expect(g.runMutation).toBeUndefined();
    expect(g.scheduler).toBeUndefined();
    expect(Object.keys(g.db).sort()).toEqual(["get", "normalizeId", "query", "system"]);
    for (const method of ["insert", "patch", "replace", "delete"]) {
      expect(method in g.db).toBe(false);
      expect(g.db[method]).toBeUndefined();
    }
    expect(typeof g.runQuery).toBe("function");
  }

  test("callers and guards run bound ctx.runQuery on create, tryCreate, send, and trySend with read-only db and no runMutation/scheduler", async () => {
    const t = initFixtureTest();
    // Caller requires at least 1 ledger row; guard requires at least 2 (and also queries the stateMachines component).
    vi.spyOn(probe, "anyone").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) >= 1;
    });
    vi.spyOn(probe, "ok").mockImplementation(async (ctx, args) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      const { id } = args as { id: string };
      const hist = await runQuery(components.stateMachines.lib.list, { machine: "tester", subject: id, paginationOpts: { numItems: 10, cursor: null } });
      return (await runQuery(countLedger, {})) >= 2 && hist.page.length >= 1;
    });

    const dueAt = Date.now() + 60_000;
    // 0 ledger rows: create and tryCreate are refused by the caller's runQuery check.
    expect(await codeOf(t.run((ctx) => tester.create(ctx, { name: "a" }, { type: "MAKE", dueAt })))).toBe("NOT_ALLOWED");
    expect(await t.run((ctx) => tester.tryCreate(ctx, { name: "a" }, { type: "MAKE", dueAt }))).toMatchObject({ status: "rejected", code: "NOT_ALLOWED" });

    // 1 ledger row: create and tryCreate pass the caller check; send and trySend are blocked by the guard's runQuery check.
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r1" }));
    const id = await created(t.run((ctx) => tester.create(ctx, { name: "a" }, { type: "MAKE", dueAt })));
    expect(await t.run((ctx) => tester.tryCreate(ctx, { name: "b" }, { type: "MAKE", dueAt }))).toMatchObject({ status: "done", to: "idle" });
    expect(await codeOf(t.run((ctx) => tester.send(ctx, id, { type: "POKE" })))).toBe("GUARD_BLOCKED");
    expect(await t.run((ctx) => tester.trySend(ctx, id, { type: "POKE" }))).toMatchObject({ status: "rejected", code: "GUARD_BLOCKED" });

    // 2 ledger rows: both caller and guard pass on send and trySend.
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r2" }));
    expect(await t.run((ctx) => tester.send(ctx, id, { type: "POKE" }))).toMatchObject({ from: "idle", to: "idle" });
    expect(await t.run((ctx) => tester.trySend(ctx, id, { type: "POKE" }))).toMatchObject({ status: "done", from: "idle", to: "idle" });
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 2 });

    // A start guard also gets bound ctx.runQuery on create and tryCreate.
    const mini = defineSchema({
      ledger: defineTable({ note: v.string() }),
      items: defineTable({ state: v.union(v.object({ kind: v.literal("open") })) }),
    });
    const item = defineMachine(
      mini,
      {
        name: "item",
        table: "items",
        history: false,
        callers: { anyone: "Anyone." },
        events: { anyone: { OPEN: {} } },
        guards: { hasLedger: "Ledger is empty." },
        states: { start: { on: { OPEN: { to: "open", guard: "hasLedger" } } }, open: {} },
      },
      {
        callers: { anyone: () => true },
        guards: {
          hasLedger: async (ctx) => {
            assertReadOnlyGuardCtx(ctx);
            const { runQuery } = ctx;
            return (await runQuery(countLedger, {})) > 0;
          },
        },
      },
    );
    defineMachines(mini, [item], builders);
    const mt = convexTest(mini, modules);
    expect(await mt.run((ctx) => item.tryCreate(ctx, {}, { type: "OPEN" }))).toMatchObject({ status: "rejected", code: "GUARD_BLOCKED" });
    expect(await codeOf(mt.run((ctx) => item.create(ctx, {}, { type: "OPEN" })))).toBe("GUARD_BLOCKED");
    await mt.run((ctx) => ctx.db.insert("ledger", { note: "ready" }));
    expect(await mt.run((ctx) => item.tryCreate(ctx, {}, { type: "OPEN" }))).toMatchObject({ status: "done", to: "open" });
    expect(await mt.run((ctx) => item.create(ctx, {}, { type: "OPEN" }))).toMatchObject({ from: "start", to: "open" });
  });

  test("inspect runs callers and guards with ctx.runQuery from both QueryCtx and MutationCtx", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);

    vi.spyOn(probe, "anyone").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) >= 1;
    });
    vi.spyOn(probe, "ok").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) >= 2;
    });

    // 0 ledger rows: caller check fails -> inspect returns null from both QueryCtx and MutationCtx.
    expect(await t.query(inspectTesterQuery, { id })).toBeNull();
    expect(await t.mutation(inspectTesterMutation, { id })).toBeNull();

    // 1 ledger row: caller passes, guard fails -> POKE is GUARD_BLOCKED in both QueryCtx and MutationCtx.
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r1" }));
    const fromQuery1 = (await t.query(inspectTesterQuery, { id }))!;
    const fromMutation1 = (await t.mutation(inspectTesterMutation, { id }))!;
    expect(fromQuery1.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: false, code: "GUARD_BLOCKED" });
    expect(fromMutation1.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: false, code: "GUARD_BLOCKED" });

    // 2 ledger rows: both caller and guard pass -> POKE is allowed in both QueryCtx and MutationCtx.
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r2" }));
    const fromQuery2 = (await t.query(inspectTesterQuery, { id }))!;
    const fromMutation2 = (await t.mutation(inspectTesterMutation, { id }))!;
    expect(fromQuery2.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: true });
    expect(fromMutation2.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: true });
  });

  test("survey runs guards with ctx.runQuery from both internalQuery and internalMutation", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);

    vi.spyOn(probe, "ok").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) >= 1;
    });

    // 0 ledger rows: POKE is GUARD_BLOCKED in both internalQuery and internalMutation.
    const q0 = (await t.query(surveyTesterQuery, { id }))!;
    const m0 = (await t.mutation(surveyTesterMutation, { id }))!;
    expect(q0.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: false, code: "GUARD_BLOCKED" });
    expect(m0.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: false, code: "GUARD_BLOCKED" });

    // 1 ledger row: POKE is allowed in both internalQuery and internalMutation.
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r1" }));
    const q1 = (await t.query(surveyTesterQuery, { id }))!;
    const m1 = (await t.mutation(surveyTesterMutation, { id }))!;
    expect(q1.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: true });
    expect(m1.events.find((e) => e.event === "POKE")).toMatchObject({ allowed: true });
  });

  test("timer delivery runs guards with bound ctx.runQuery and read-only GuardCtx", async () => {
    const t = initFixtureTest();
    const ledgerId = await t.run((ctx) => ctx.db.insert("ledger", { note: "keep-going" }));
    vi.spyOn(probe, "pollMore").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) > 0;
    });

    const id = await created(t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 99 })));
    // With a ledger row present, the timer's guard returns true and keeps polling.
    await advanceTime(t, TICK_MS);
    expect(await t.run(async (ctx) => (await ctx.db.get("polls", id))!.state)).toMatchObject({ kind: "watching", ticks: 1 });

    // Once the ledger row is removed, the next timer delivery sees 0 and stops.
    await t.run((ctx) => ctx.db.delete("ledger", ledgerId));
    await advanceTime(t, TICK_MS);
    expect(await t.run(async (ctx) => (await ctx.db.get("polls", id))!.state)).toEqual({ kind: "stopped" });
  });

  test("ViewerChecks read and send receive bound ctx.runQuery, read-only db, and no runMutation/scheduler", async () => {
    const t = initFixtureTest();
    const [id] = await makeTesters(t, 1);

    vi.spyOn(probe, "viewerRead").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) >= 1;
    });
    vi.spyOn(probe, "viewerSend").mockImplementation(async (ctx) => {
      assertReadOnlyGuardCtx(ctx);
      const { runQuery } = ctx as GuardCtx;
      return (await runQuery(countLedger, {})) >= 2;
    });

    // 0 ledger rows: read fails -> queries return null, mutations refuse with VIEWER_SEND_OFF.
    expect(await t.query(viewerOverview, {})).toBeNull();
    expect(await t.query(viewerRow, { table: "testers", id })).toBeNull();
    expect(await codeOf(t.mutation(viewerSend, { machine: "tester", id, event: { type: "POKE" } }))).toBe("VIEWER_SEND_OFF");
    expect(await codeOf(t.mutation(viewerCreate, { machine: "tester", fields: { name: "v" }, event: { type: "MAKE", dueAt: Date.now() + 60_000 } }))).toBe("VIEWER_SEND_OFF");

    // 1 ledger row: read passes, send fails.
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r1" }));
    expect(await t.query(viewerOverview, {})).toMatchObject({ send: false });
    expect(await t.query(viewerRow, { table: "testers", id })).not.toBeNull();
    expect(await codeOf(t.mutation(viewerSend, { machine: "tester", id, event: { type: "POKE" } }))).toBe("VIEWER_SEND_OFF");
    expect(await codeOf(t.mutation(viewerCreate, { machine: "tester", fields: { name: "v" }, event: { type: "MAKE", dueAt: Date.now() + 60_000 } }))).toBe("VIEWER_SEND_OFF");

    // 2 ledger rows: both read and send pass, including through MutationCtx (where db must still be read-only).
    await t.run((ctx) => ctx.db.insert("ledger", { note: "r2" }));
    expect(await t.query(viewerOverview, {})).toMatchObject({ send: true });
    expect(await t.mutation(viewerSend, { machine: "tester", id, event: { type: "POKE" } })).toMatchObject({ status: "done", to: "idle" });
    expect(await t.mutation(viewerCreate, { machine: "tester", fields: { name: "v" }, event: { type: "MAKE", dueAt: Date.now() + 60_000 } })).toMatchObject({ status: "done", to: "idle" });
    expect(await testerState(t, id)).toMatchObject({ kind: "idle", n: 1 });
  });
});
