/// <reference types="vite/client" />
/**
 * This part of the timers oracle owns listTimerFailures, findDueTimers,
 * listFailingTimers and retryFailingTimers in machine.ts and the component's
 * failingTimers and retryTimers when failure records span several pages.
 *
 * ```ts
 * await machines.listFailingTimers(ctx) // → all 2,001 records, each once
 * await machines.findDueTimers(ctx, { name: "timers" }) // → the last row waits for its retry too
 * await machines.retryFailingTimers(ctx, { event: "DUE" }) // → 1, even if the first 1,000 are for other events
 * await machines.retryFailingTimers(ctx, {}) // → clears every remaining record
 * ```
 *
 * What if a page contains no matching failure? A page ends a read, but
 * it can't end a retry or make a later timer fire early. For every table
 * here the whole set of failures determines the list, the worker's retry
 * decision and which failures an operator clears (README Timers and API).
 *
 * The model filters a set of subjects with no pages. The driver seeds
 * old timers from a removed machine, then one current row in backoff.
 * It asks for work immediately and at the retry time, without delivering
 * either batch, then reads the list after each operator call. The other
 * timer laws cover delivery, error text and how records are written.
 * This checks up to 2,001 failures within one transaction's read limits.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { convexTest } from "convex-test";
import { vi } from "vitest";
import type { MutationCtx } from "../component/_generated/server.js";
import { getInternalCtx, register } from "../test.js";
import { timedMachines as machines } from "./fixtures/oracle.timers.machines.fixture.js";
import schema from "./fixtures/oracle.timers.schema.fixture.js";

const modules = import.meta.glob(["./_generated/*.ts", "./fixtures/oracle.timers.*.fixture.ts"]);
const dueAt = 1_700_000_000_000;
type Component = { runInComponent(path: string, fn: (ctx: MutationCtx) => Promise<void>): Promise<void> };
type Filter = { machine?: string; state?: string; event?: string };
type Table = { size: number; filter: Filter };
const tables: Table[] = [
  { size: 1_001, filter: { event: "DUE" } },
  { size: 1_000, filter: { state: "waiting" } },
  { size: 1_002, filter: { machine: "archived" } },
  { size: 2_001, filter: {} },
];
const current = { machine: "job", state: "waiting", event: "DUE" };
const last = "last";
const law = "every failure counts";

// A timer stops scanning at 50 failures, so distribute the older records
// across distinct timers. "archived" sorts before "job" so the live row
// comes last both in the by_event index and in insertion order.
function resolveTable({ size, filter }: Table) {
  const old = Array.from({ length: size - 1 }, (_, i) => ({ machine: "archived", subject: "row" + i, state: "past", event: "T" + Math.floor(i / 50) }));
  return { old, filter };
}
type Plan = ReturnType<typeof resolveTable>;
function predictRetries({ old, filter }: Plan) {
  const rows = [...old, { ...current, subject: last }];
  const kept = rows.filter(row => Object.entries(filter).some(([key, value]) => row[key as keyof Filter] !== value));
  return {
    listed: rows.map(row => row.subject).sort(),
    waiting: [],
    due: [{ ...current, id: last, dueAt, failed: true }],
    retried: rows.length - kept.length,
    repeated: 0,
    remaining: kept.map(row => row.subject).sort(),
    cleared: kept.length,
    final: [],
  };
}

async function driveRetries({ old, filter }: Plan, observe: (name: string, value: unknown) => void) {
  vi.useFakeTimers({ now: dueAt });
  try {
    const t = convexTest({ schema, modules, transactionLimits: true });
    register(t);
    const id = await t.run(ctx => ctx.db.insert("jobs", { name: last, mode: "broken", state: { kind: "waiting", dueBy: dueAt } }));
    await (t as unknown as Component).runInComponent("stateMachines", async ({ db }) => {
      const failed = { dueAt, error: "down", attempts: 1, retryAt: dueAt + 60_000 };
      for (const row of old) await db.insert("failures", { ...failed, ...row });
      await db.insert("failures", { ...failed, ...current, subject: id });
    });
    const alias = (subject: string) => subject === id ? last : subject;
    const listSubjects = async () => (await t.run(async ctx => machines.listFailingTimers(await getInternalCtx(machines, ctx)))).map(row => alias(row.subject)).sort();
    const listDue = async () => {
      const result = await t.run(async ctx => machines.findDueTimers(await getInternalCtx(machines, ctx), { name: "timers" }));
      return result.kind === "work" ? result.batch.items.map(item => ({ ...item, id: alias(item.id) })) : [];
    };
    const retryFailures = (args: Filter) => t.run(async ctx => machines.retryFailingTimers(await getInternalCtx(machines, ctx), args));
    const listed = await listSubjects();
    const waiting = await listDue();
    vi.advanceTimersByTime(60_000);
    const due = await listDue();
    const retried = await retryFailures(filter);
    const repeated = await retryFailures(filter);
    const remaining = await listSubjects();
    const cleared = await retryFailures({});
    observe("failures", { listed, waiting, due, retried, repeated, remaining, cleared, final: await listSubjects() });
  } catch (error) {
    observe("failures", { error: String(error) });
  } finally {
    vi.useRealTimers();
  }
}

oracleProperty<Table, ReturnType<typeof predictRetries>, Plan>({
  id: "timers-failure-pages",
  // The gap runner treats Convex registration and the nested handler as separate functions.
  owns: ["src/component/lib.ts#handler", "src/client/machine.ts#listFailingTimers", "src/client/machine.ts#findDueTimers", "src/client/machine.ts#retryFailingTimers", "src/component/lib.ts#failingTimers", "src/component/lib.ts#retryTimers"],
  law: {
    statement: "For every failure table, listing, waiting for backoff and clearing exactly the matching failures include records on every page.",
    authority: "README.md Timers, listFailingTimers and retryFailingTimers. The timers oracle's delivery and retry laws.",
    limits: "One current job after up to 2,000 stale records. Queries and retries run before the scheduled worker.",
  },
  histories: { enumerated: tables, states: ["full page", "second page", "third page"] },
  label: p => `${p.size} failures, retry ${JSON.stringify(p.filter)}`,
  resolve: resolveTable,
  reached: p => [p.old.length < 1_000 ? "full page" : p.old.length < 2_000 ? "second page" : "third page"],
  model: predictRetries,
  driver: driveRetries,
  check: (_p, trace, expected) => differs("failures", law, trace[0]?.value, expected) ?? pass,
  calibrations: [{
    name: "a filtered retry stopped at the first page", law, history: { enumerated: 0 },
    corrupt: trace => trace.map(item => ({ ...item, value: { ...(item.value as object), retried: 0 } })),
  }],
});
