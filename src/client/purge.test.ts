import { defineSchema, defineTable, makeFunctionReference } from "convex/server";
import { ConvexError, v, type GenericId } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { color, job, machines, poll, power, probe, tester } from "./fixtures/machines.fixture.js";
import { defineMachine, defineMachines, type PurgeOptions } from "./machine.js";
import { advanceTime, components, getInternalCtx, initFixtureTest, listHistoryOf, modules } from "./setup.test.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type T = ReturnType<typeof initFixtureTest>;
type Ctx = Parameters<Parameters<T["run"]>[0]>[0];
type Failure = { machine: string; subject: string; state: string; event: string; dueAt: number; error: string; attempts: number; retryAt: number };

const internal = (ctx: Ctx) => getInternalCtx(machines, ctx);
const history = (t: T, machine: string, subject: string) => listHistoryOf(t, machine, subject);
const failing = (t: T) => t.query(makeFunctionReference<"query", Record<string, never>, Failure[]>("fixtures/machines.fixture:listFailingTimers"), {});
const MIA = { subject: "mia" };

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (caught) {
    return caught instanceof ConvexError && typeof caught.data === "object" && caught.data && "code" in caught.data
      ? (caught.data as { code: string }).code
      : String(caught);
  }
}

async function makeJob(t: T, finish = false) {
  const { id } = await t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" }));
  if (finish) {
    await t.run(async (ctx) => job.send(await internal(ctx), id, { type: "START" }));
    await t.run(async (ctx) => job.send(await internal(ctx), id, { type: "FINISH" }));
  }
  return id;
}

async function makeTester(t: T, name: string, stop = false) {
  const { id } = await t.run((ctx) => tester.create(ctx, { name }, { type: "MAKE", dueAt: Date.now() + 60_000 }));
  if (stop) await t.run((ctx) => tester.send(ctx, id, { type: "STOP" }));
  return id;
}

describe("scoped history deletion and purge options", () => {
  test("purge keeps default behavior when dropHistory is omitted or false", async () => {
    const t = initFixtureTest();
    const id1 = await makeJob(t, true);
    const id2 = await makeJob(t, false);

    expect(await t.run(async (ctx) => job.purge(await internal(ctx), id1))).toEqual({ deleted: true, more: false });
    expect(await t.run((ctx) => ctx.db.get("jobs", id1))).toBeNull();
    expect((await history(t, "job", id1)).at(-1)).toMatchObject({ kind: "purged", from: "done", reasons: [] });

    const opts: PurgeOptions = { force: true, dropHistory: false };
    expect(await t.run(async (ctx) => job.purge(await internal(ctx), id2, opts))).toEqual({ deleted: true, more: false });
    expect(await t.run((ctx) => ctx.db.get("jobs", id2))).toBeNull();
    expect((await history(t, "job", id2)).at(-1)).toMatchObject({ kind: "purged", from: "queued", reasons: ["forced"] });
  });

  test("purge with dropHistory deletes row and all its history without appending a purged fact, preserving other rows", async () => {
    const t = initFixtureTest();
    const doomed = await makeJob(t, true);
    const kept = await makeJob(t, true);
    expect(await history(t, "job", doomed)).toHaveLength(3);
    expect(await history(t, "job", kept)).toHaveLength(3);

    expect(await t.run(async (ctx) => job.purge(await internal(ctx), doomed, { dropHistory: true }))).toEqual({ deleted: true, more: false });
    expect(await t.run((ctx) => ctx.db.get("jobs", doomed))).toBeNull();
    expect(await history(t, "job", doomed)).toEqual([]);
    expect(await t.run((ctx) => ctx.db.get("jobs", kept))).not.toBeNull();
    expect(await history(t, "job", kept)).toHaveLength(3);
  });

  test("purge with dropHistory still enforces finality unless forced, and clears failing timers immediately", async () => {
    const t = initFixtureTest();
    const doomed = await makeTester(t, "doomed");
    const kept = await makeTester(t, "kept");
    vi.spyOn(probe, "due").mockRejectedValue(new Error("downstream outage"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toHaveLength(2);

    // Non-final row is rejected before deleting anything or touching history/failures.
    expect(await codeOf(t.run(async (ctx) => tester.purge(await internal(ctx), doomed, { dropHistory: true })))).toBe("NOT_FINAL");
    expect(await t.run((ctx) => ctx.db.get("testers", doomed))).not.toBeNull();
    expect(await history(t, "tester", doomed)).toHaveLength(1);
    expect(await failing(t)).toHaveLength(2);

    // Forced dropHistory removes row, history, and failing timer immediately without waiting for the loop.
    expect(await t.run(async (ctx) => tester.purge(await internal(ctx), doomed, { force: true, dropHistory: true }))).toEqual({
      deleted: true,
      more: false,
    });
    expect(await t.run((ctx) => ctx.db.get("testers", doomed))).toBeNull();
    expect(await history(t, "tester", doomed)).toEqual([]);
    expect(await failing(t)).toEqual([expect.objectContaining({ machine: "tester", subject: kept })]);
    expect(await history(t, "tester", kept)).toHaveLength(1);
  });

  test("purge with dropHistory on a multi-machine table wipes history for every machine on the table", async () => {
    const t = initFixtureTest();
    const { id: lamp1 } = await t.run((ctx) => power.create(ctx, { name: "hall" }, { type: "INSTALL" }));
    const { id: lamp2 } = await t.run((ctx) => power.create(ctx, { name: "den" }, { type: "INSTALL" }));
    await t.run((ctx) => power.send(ctx, lamp1, { type: "TURN_ON" }));
    await t.run((ctx) => color.send(ctx, lamp2, { type: "PAINT", hue: 120 }));

    expect((await history(t, "power", lamp1)).length).toBeGreaterThan(0);
    expect((await history(t, "color", lamp1)).length).toBeGreaterThan(0);

    expect(await t.run(async (ctx) => power.purge(await internal(ctx), lamp1, { force: true, dropHistory: true }))).toEqual({
      deleted: true,
      more: false,
    });
    expect(await t.run((ctx) => ctx.db.get("lamps", lamp1))).toBeNull();
    expect(await history(t, "power", lamp1)).toEqual([]);
    expect(await history(t, "color", lamp1)).toEqual([]);
    expect((await history(t, "power", lamp2)).length).toBeGreaterThan(0);
    expect((await history(t, "color", lamp2)).length).toBeGreaterThan(0);
  });

  test("purge with dropHistory is bounded to one batch per call and keeps the row until more is false", async () => {
    const t = initFixtureTest();
    const id = await makeJob(t, true);
    const extra = Array.from({ length: 550 }, (_, i) => ({
      machine: "job",
      subject: id,
      kind: "step" as const,
      event: `E${i}`,
      from: "running",
      to: "running",
      by: "server",
      reasons: [],
    }));
    await t.run((ctx) => ctx.runMutation(components.stateMachines.lib.record, { facts: extra }));
    expect(await history(t, "job", id)).toHaveLength(553);

    // First call deletes one default batch (500) and keeps the row so the caller can resume in the next transaction.
    let componentCalls = 0;
    const first = await t.run(async (ctx) => {
      const inner = await internal(ctx);
      const origRunMutation = inner.runMutation.bind(inner);
      const spyCtx = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
        runMutation: (fn: unknown, args: unknown) => {
          componentCalls++;
          return origRunMutation(fn as never, args as never);
        },
      });
      return await job.purge(spyCtx, id, { dropHistory: true });
    });
    expect(first).toEqual({ deleted: false, more: true });
    expect(componentCalls).toBe(1);
    expect(await t.run((ctx) => ctx.db.get("jobs", id))).not.toBeNull();
    expect(await history(t, "job", id)).toHaveLength(53);

    // Second call finishes draining history and deletes the row.
    expect(await t.run(async (ctx) => job.purge(await internal(ctx), id, { dropHistory: true }))).toEqual({ deleted: true, more: false });
    expect(await t.run((ctx) => ctx.db.get("jobs", id))).toBeNull();
    expect(await history(t, "job", id)).toEqual([]);

    // Custom limit and invalid limit validation.
    const small = await makeJob(t, true);
    expect(await t.run(async (ctx) => job.purge(await internal(ctx), small, { dropHistory: true, limit: 2 }))).toEqual({ deleted: false, more: true });
    expect(await t.run((ctx) => ctx.db.get("jobs", small))).not.toBeNull();
    expect(await history(t, "job", small)).toHaveLength(1);
    expect(await t.run(async (ctx) => job.purge(await internal(ctx), small, { dropHistory: true, limit: 2 }))).toEqual({ deleted: true, more: false });
    expect(await t.run((ctx) => ctx.db.get("jobs", small))).toBeNull();

    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(t.run(async (ctx) => job.purge(await internal(ctx), small, { dropHistory: true, limit }))).rejects.toThrow("limit");
      await expect(t.run(async (ctx) => job.purgeMany(await internal(ctx), [], { dropHistory: true, limit }))).rejects.toThrow("limit");
    }
  });

  test("purgeMany validates finality across all existing rows atomically before writing anything", async () => {
    const t = initFixtureTest();
    const final1 = await makeJob(t, true);
    const active = await makeJob(t, false);
    const final2 = await makeJob(t, true);

    for (const dropHistory of [false, true]) {
      expect(await codeOf(t.run(async (ctx) => job.purgeMany(await internal(ctx), [final1, active, final2], { dropHistory })))).toBe("NOT_FINAL");
      expect(await t.run((ctx) => ctx.db.get("jobs", final1))).not.toBeNull();
      expect(await t.run((ctx) => ctx.db.get("jobs", active))).not.toBeNull();
      expect(await t.run((ctx) => ctx.db.get("jobs", final2))).not.toBeNull();
      expect(await history(t, "job", final1)).toHaveLength(3);
      expect(await history(t, "job", active)).toHaveLength(1);
      expect(await history(t, "job", final2)).toHaveLength(3);
    }
  });

  test("purgeMany deduplicates IDs, skips missing IDs, and batches purged facts into a single component record call", async () => {
    const t = initFixtureTest();
    const final1 = await makeJob(t, true);
    const final2 = await makeJob(t, true);
    const gone = await makeJob(t, true);
    await t.run(async (ctx) => job.purge(await internal(ctx), gone));

    // Empty or all-missing lists return { deleted: 0, more: false } without writing.
    expect(await t.run(async (ctx) => job.purgeMany(await internal(ctx), []))).toEqual({ deleted: 0, more: false });
    expect(await t.run(async (ctx) => job.purgeMany(await internal(ctx), [gone, "not-an-id" as GenericId<"jobs">]))).toEqual({
      deleted: 0,
      more: false,
    });

    let recordCalls = 0;
    const result = await t.run(async (ctx) => {
      const inner = await internal(ctx);
      const origRunMutation = inner.runMutation.bind(inner);
      const spyCtx = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
        runMutation: (fn: unknown, args: unknown) => {
          recordCalls++;
          return origRunMutation(fn as never, args as never);
        },
      });
      return await job.purgeMany(spyCtx, [final1, gone, final1, final2, final2]);
    });

    expect(result).toEqual({ deleted: 2, more: false });
    expect(recordCalls).toBe(1);
    expect(await t.run((ctx) => ctx.db.get("jobs", final1))).toBeNull();
    expect(await t.run((ctx) => ctx.db.get("jobs", final2))).toBeNull();
    expect((await history(t, "job", final1)).filter((e) => e.kind === "purged")).toHaveLength(1);
    expect((await history(t, "job", final2)).filter((e) => e.kind === "purged")).toHaveLength(1);
  });

  test("purgeMany with dropHistory is bounded per call, resumes cleanly past >500 history rows, and handles multi-machine tables", async () => {
    const t = initFixtureTest();
    const t1 = await makeTester(t, "t1");
    const t2 = await makeTester(t, "t2");
    const survivor = await makeTester(t, "survivor");
    vi.spyOn(probe, "due").mockRejectedValue(new Error("outage"));
    await advanceTime(t, 61_000);
    expect(await failing(t)).toHaveLength(3);

    // Add >500 total history rows across t1 and t2 so callers resume across transactions.
    const factsFor = (subject: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        machine: "tester",
        subject,
        kind: "step" as const,
        event: `E${i}`,
        from: "idle",
        to: "idle",
        by: "server",
        reasons: [],
      }));
    await t.run((ctx) => ctx.runMutation(components.stateMachines.lib.record, { facts: [...factsFor(t1, 300), ...factsFor(t2, 300)] }));

    // Transaction 1: bounded to 500 component deletes, app rows stay until drained.
    expect(await t.run(async (ctx) => tester.purgeMany(await internal(ctx), [t1, t2, t1], { force: true, dropHistory: true }))).toEqual({
      deleted: 0,
      more: true,
    });
    expect(await t.run((ctx) => ctx.db.get("testers", t1))).not.toBeNull();
    expect(await t.run((ctx) => ctx.db.get("testers", t2))).not.toBeNull();

    // Transaction 2: drains remaining history and failing timers, then deletes both rows.
    expect(await t.run(async (ctx) => tester.purgeMany(await internal(ctx), [t1, t2, t1], { force: true, dropHistory: true }))).toEqual({
      deleted: 2,
      more: false,
    });
    expect(await t.run((ctx) => ctx.db.get("testers", t1))).toBeNull();
    expect(await t.run((ctx) => ctx.db.get("testers", t2))).toBeNull();
    expect(await history(t, "tester", t1)).toEqual([]);
    expect(await history(t, "tester", t2)).toEqual([]);
    expect(await failing(t)).toEqual([expect.objectContaining({ machine: "tester", subject: survivor })]);
    expect(await history(t, "tester", survivor)).toHaveLength(1);

    // Multi-machine table via purgeMany with dropHistory.
    const { id: lamp1 } = await t.run((ctx) => power.create(ctx, { name: "a" }, { type: "INSTALL" }));
    const { id: lamp2 } = await t.run((ctx) => power.create(ctx, { name: "b" }, { type: "INSTALL" }));
    expect(await t.run(async (ctx) => power.purgeMany(await internal(ctx), [lamp1, lamp2], { force: true, dropHistory: true }))).toEqual({
      deleted: 2,
      more: false,
    });
    expect(await history(t, "power", lamp1)).toEqual([]);
    expect(await history(t, "color", lamp1)).toEqual([]);
    expect(await history(t, "power", lamp2)).toEqual([]);
    expect(await history(t, "color", lamp2)).toEqual([]);
  });

  test("purgeMany with history: false machine deletes rows without writing purged facts", async () => {
    const t = initFixtureTest();
    const { id: p1 } = await t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 0 }));
    const { id: p2 } = await t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 0 }));
    await t.run((ctx) => poll.send(ctx, p1, { type: "STOP" }));
    await t.run((ctx) => poll.send(ctx, p2, { type: "STOP" }));

    expect(await t.run(async (ctx) => poll.purgeMany(await internal(ctx), [p1, p2]))).toEqual({ deleted: 2, more: false });
    expect(await t.run((ctx) => ctx.db.get("polls", p1))).toBeNull();
    expect(await t.run((ctx) => ctx.db.get("polls", p2))).toBeNull();
    expect(await history(t, "poll", p1)).toEqual([]);
  });

  test("machines.deleteSubjectHistory enforces internal-only, deletes scoped data, and handles catalogs without a component", async () => {
    const t = initFixtureTest();
    const id1 = await makeJob(t, true);
    const id2 = await makeJob(t, true);

    expect(await codeOf(t.run((ctx) => machines.deleteSubjectHistory(ctx as never, { subjects: [{ machine: "job", subject: id1 }] })))).toBe("INTERNAL_ONLY");
    expect(
      await t.run(async (ctx) =>
        machines.deleteSubjectHistory(await internal(ctx), { subjects: [{ machine: "job", subject: id1 }], limit: 2 }),
      ),
    ).toEqual({ deletedHistory: 2, deletedFailures: 0, more: true });
    expect(
      await t.run(async (ctx) =>
        machines.deleteSubjectHistory(await internal(ctx), { subjects: [{ machine: "job", subject: id1 }], limit: 2 }),
      ),
    ).toEqual({ deletedHistory: 1, deletedFailures: 0, more: false });
    expect(await history(t, "job", id1)).toEqual([]);
    expect(await history(t, "job", id2)).toHaveLength(3);

    // Catalog with no component configured (history: false, no timers).
    const plainSchema = defineSchema({
      items: defineTable({ state: v.union(v.object({ kind: v.literal("open") }), v.object({ kind: v.literal("closed") })) }),
    });
    const item = defineMachine(
      plainSchema,
      {
        name: "item",
        table: "items",
        history: false,
        callers: { anyone: "" },
        events: { anyone: { MAKE: {}, CLOSE: {} } },
        states: { start: { on: { MAKE: { to: "open" } } }, open: { on: { CLOSE: { to: "closed" } } }, closed: {} },
      },
      { callers: { anyone: () => true } },
    );
    const plainCatalog = defineMachines(plainSchema, [item]);
    const pt = convexTest(plainSchema, modules);
    const { id: itemId } = await pt.run((ctx) => item.create(ctx, {}, { type: "MAKE" }));
    await pt.run((ctx) => item.send(ctx, itemId, { type: "CLOSE" }));
    expect(
      await pt.run(async (ctx) => plainCatalog.deleteSubjectHistory(await getInternalCtx(plainCatalog, ctx), { subjects: [{ machine: "item", subject: itemId }] })),
    ).toEqual({ deletedHistory: 0, deletedFailures: 0, more: false });
    await expect(
      pt.run(async (ctx) => plainCatalog.deleteSubjectHistory(await getInternalCtx(plainCatalog, ctx), { subjects: [], limit: 0 })),
    ).rejects.toThrow("limit");
    expect(await pt.run(async (ctx) => item.purgeMany(await getInternalCtx(plainCatalog, ctx), [itemId], { dropHistory: true }))).toEqual({
      deleted: 1,
      more: false,
    });
    expect(await pt.run((ctx) => ctx.db.get("items", itemId))).toBeNull();
  });
});
