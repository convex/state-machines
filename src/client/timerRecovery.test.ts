/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getInternalCtx, register } from "../test.js";
import { timedMachines as machines } from "./fixtures/oracle.timers.machines.fixture.js";
import schema from "./fixtures/oracle.timers.schema.fixture.js";

const modules = import.meta.glob(["./_generated/*.ts", "./fixtures/oracle.timers.*.fixture.ts"]);
const dueAt = 1_700_000_000_000;
const timer = { machine: "job", state: "waiting", event: "DUE" };

beforeEach(() => { vi.useFakeTimers({ now: dueAt }); });
afterEach(() => { vi.useRealTimers(); });

test("a worker can finish a batch after an operator cleared the failure it saw", async () => {
  const t = convexTest({ schema, modules, transactionLimits: true });
  const component = register(t);
  const id = await t.run(ctx => ctx.db.insert("jobs", { name: "one", mode: "ok", state: { kind: "waiting", dueBy: dueAt } }));
  const fail = (machine: string, subject: string) => t.run(ctx =>
    ctx.runMutation(component.lib.timerFailed, { ...timer, machine, subject, dueAt, error: "down" }),
  );
  await fail("job", id);
  await fail("archived", "old");
  vi.advanceTimersByTime(60_000);
  const work = await t.run(async ctx => machines.findDueTimers(await getInternalCtx(machines, ctx), { name: "timers" }));
  if (work.kind !== "work") throw new Error("Expected a due row and a stale record");
  expect(work.batch.items).toMatchObject([{ id, failed: true }]);
  expect(work.batch.stale).toMatchObject([{ subject: "old" }]);

  // The worker reads a snapshot. Admin retries can already have removed
  // both the pending retry and the stale record by the time it writes.
  expect(await t.run(async ctx => machines.retryFailingTimers(await getInternalCtx(machines, ctx)))).toBe(2);
  await fail("other", "keep");
  await t.run(async ctx => machines.deliverDueTimers(await getInternalCtx(machines, ctx), work.batch));
  expect((await t.run(ctx => ctx.db.get("jobs", id)))?.state.kind).toBe("idle");
  expect(await t.run(async ctx => machines.listFailingTimers(await getInternalCtx(machines, ctx)))).toMatchObject([{ subject: "keep" }]);
});

// Measure the full operator call, including waking the worker. Its fixed
// overhead can change, so compare against the same call with one failure.
async function measureRetry(filter: Partial<typeof timer>, unrelated: Partial<typeof timer>[]) {
  const t = convexTest({ schema, modules, transactionLimits: true });
  const component = register(t);
  await t.run(async ctx => {
    const fail = (subject: string, fields: Partial<typeof timer>) =>
      ctx.runMutation(component.lib.timerFailed, { ...timer, subject, dueAt, error: "down", ...fields });
    for (const [i, fields] of unrelated.entries()) await fail("other" + i, fields);
    await fail("target", {});
  });
  return await t.run(async ctx => {
    const count = await machines.retryFailingTimers(await getInternalCtx(machines, ctx), filter);
    const metrics = await ctx.meta.getTransactionMetrics();
    return { count, reads: metrics.documentsRead.used };
  });
}

test.each([
  { filter: { machine: "job" }, other: { machine: "alarm" } },
  { filter: { machine: "job", state: "waiting" }, other: { state: "ticking" } },
  { filter: timer, other: { event: "OTHER" } },
])("a retry for $filter does not read failures outside its index range", async ({ filter, other }) => {
  const alone = await measureRetry(filter, []);
  expect(alone.count).toBe(1);
  expect(await measureRetry(filter, Array(12).fill(other))).toEqual(alone);
});
