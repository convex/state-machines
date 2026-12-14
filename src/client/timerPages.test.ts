import type { MutationCtx } from "../component/_generated/server.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getInternalCtx, initFixtureTest } from "./setup.test.js";
import { machines } from "./fixtures/machines.fixture.js";

beforeEach(() => vi.useFakeTimers({ now: 1_700_000_000_000 }));
afterEach(() => vi.useRealTimers());

// Seed failure records directly. A normal timer pauses at 50 failures, so
// many independent timers have to fail before the table spans pages.
type App = ReturnType<typeof initFixtureTest>;
type Component = { runInComponent(path: string, fn: (ctx: MutationCtx) => Promise<void>): Promise<void> };
async function seedFailures(t: App, count: number) {
  const dueAt = Date.now();
  const id = await t.run(ctx => ctx.db.insert("testers", { name: "last", state: { kind: "idle", n: 0, dueAt, data: new ArrayBuffer(0) } }));
  await (t as unknown as Component).runInComponent("stateMachines", async ({ db }) => {
    const failed = { dueAt, error: "down", attempts: 1, retryAt: dueAt + 60_000 };
    for (let i = 0; i < count; i++) {
      await db.insert("failures", { ...failed, machine: "old", subject: "row" + i, state: "waiting", event: "T" + Math.floor(i / 50) });
    }
    await db.insert("failures", { ...failed, machine: "tester", subject: id, state: "idle", event: "DUE" });
  });
  return id;
}
const listFailures = (t: App) => t.run(async ctx => machines.listFailingTimers(await getInternalCtx(machines, ctx)));
const retryFailures = (t: App, filter: { machine?: string; state?: string; event?: string }) =>
  t.run(async ctx => machines.retryFailingTimers(await getInternalCtx(machines, ctx), filter));

test("listFailingTimers returns every failure exactly once across three pages", async () => {
  const t = initFixtureTest();
  const id = await seedFailures(t, 2_000);
  const rows = await listFailures(t);
  expect(rows).toHaveLength(2_001);
  expect(new Set(rows.map(row => row.subject))).toEqual(new Set([...Array.from({ length: 2_000 }, (_, i) => "row" + i), id]));
});

test("the worker waits for the retry on page two while it clears stale failures", async () => {
  const t = initFixtureTest();
  const id = await seedFailures(t, 1_000);
  const work = () => t.run(async ctx => machines.findDueTimers(await getInternalCtx(machines, ctx), { name: "timers" }));
  const before = await work();
  expect(before.kind === "work" && before.batch.items).toEqual([]);
  vi.advanceTimersByTime(60_000);
  const after = await work();
  expect(after.kind === "work" && after.batch.items).toEqual([{ machine: "tester", id, state: "idle", event: "DUE", dueAt: Date.now() - 60_000, failed: true }]);
});

test("a retry matches beyond a full page of other events and preserves the rest", async () => {
  const t = initFixtureTest();
  await seedFailures(t, 1_001);
  expect(await retryFailures(t, { event: "DUE" })).toBe(1);
  expect(await retryFailures(t, { event: "DUE" })).toBe(0);
  expect(await retryFailures(t, { machine: "old" })).toBe(1_001);
  expect(await listFailures(t)).toEqual([]);
});

test("retrying every failure drains a full page and the row after it", async () => {
  const t = initFixtureTest();
  await seedFailures(t, 1_000);
  expect(await retryFailures(t, {})).toBe(1_001);
  expect(await retryFailures(t, {})).toBe(0);
});
