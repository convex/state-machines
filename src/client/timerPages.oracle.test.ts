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
 * We read component pages at a different size too. Neither listing
 * promises a sort order. Each must contain the same subjects exactly once.
 *
 * A separate worker run checks that cleanup makes progress alongside
 * delivery, and that a paused timer on one machine cannot hide the next
 * retry on another. Its first page holds either obsolete records or live
 * failures on a paused timer. We seed the records directly, so these
 * checks cover recovery, not how such a backlog can accumulate.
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
  { size: 1_002, filter: { state: "waiting" } },
  { size: 1_002, filter: { machine: "archived", event: "T020" } },
];
const current = { machine: "job", state: "waiting", event: "DUE" };
const last = "last";
const law = "every failure counts";

// A timer stops scanning at 50 failures, so distribute the older records
// across distinct timers. "archived" sorts before "job" so the live row
// comes last both in the by_event index and in insertion order.
function resolveTable({ size, filter }: Table) {
  const old = Array.from({ length: size - 1 }, (_, i) => ({ machine: "archived", subject: "row" + i, state: "past", event: "T" + String(Math.floor(i / 50)).padStart(3, "0") }));
  return { old, filter };
}
type Plan = ReturnType<typeof resolveTable>;
function predictRetries({ old, filter }: Plan) {
  const rows = [...old, { ...current, subject: last }];
  const kept = rows.filter(row => Object.entries(filter).some(([key, value]) => row[key as keyof Filter] !== value));
  return {
    listed: rows.map(row => row.subject).sort(),
    direct: rows.map(row => row.subject).sort(),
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
    const component = register(t);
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
    // Different boundaries exercise the component cursor independently.
    const direct: string[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await t.run(ctx => ctx.runQuery(component.lib.failingTimers, { paginationOpts: { numItems: 389, cursor } }));
      if (page.page.length > 389 || direct.length + page.page.length > old.length + 1 ||
          (!page.isDone && (!page.page.length || page.continueCursor === cursor))) throw new Error("Invalid failure page");
      direct.push(...page.page.map(row => alias(row.subject)));
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    const waiting = await listDue();
    vi.advanceTimersByTime(60_000);
    const due = await listDue();
    const retried = await retryFailures(filter);
    const repeated = await retryFailures(filter);
    const remaining = await listSubjects();
    const cleared = await retryFailures({});
    observe("failures", { listed, direct: direct.sort(), waiting, due, retried, repeated, remaining, cleared, final: await listSubjects() });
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

// Exercise a real worker mutation at the first retry with other failures
// before it. A smaller index-range budget makes excessive cleanup visible
// without needing thousands of nested mutations to exhaust the host.
type Backlog = { stale: boolean; older: number; jobs: number };
const backlogs: Backlog[] = [
  { stale: true, older: 26, jobs: 1 },
  { stale: true, older: 1_001, jobs: 1 },
  { stale: false, older: 1_000, jobs: 1 },
  { stale: false, older: 1_000, jobs: 50 },
];
const workerLaw = "progress through failures";

// The older live alarms are paused. An unrelated job still wakes the
// loop after one minute and succeeds unless its own timer is paused too.
function predictWork({ stale, jobs }: Backlog) {
  const paused = jobs >= 50;
  return {
    before: stale ? "cleanup" : paused ? "asleep" : 60_000,
    delivered: paused ? 0 : jobs,
    jobsLeft: paused ? jobs : 0,
    cleanupProgress: stale,
    preservedOthers: true,
  };
}

async function driveWork({ stale, older, jobs }: Backlog, observe: (name: string, value: unknown) => void) {
  vi.useFakeTimers({ now: dueAt });
  try {
    const t = convexTest({ schema, modules, transactionLimits: stale ? { databaseQueries: 96 } : true });
    register(t);
    const seed = (table: "jobs" | "alarms", count: number) => t.run(async ctx => {
      const ids = [];
      for (let i = 0; i < count; i++)
        ids.push(await ctx.db.insert(table, { name: String(i), mode: "ok", state: { kind: "waiting", dueBy: dueAt } }));
      return ids;
    });
    const prior = stale ? Array.from({ length: older }, (_, i) => "gone" + i) : await seed("alarms", older);
    const ids = await seed("jobs", jobs);
    await (t as unknown as Component).runInComponent("stateMachines", async ({ db }) => {
      const failed = { ...current, dueAt, error: "down", attempts: 1, retryAt: dueAt + 60_000 };
      for (const subject of prior) await db.insert("failures", { ...failed, subject, machine: stale ? "archived" : "alarm" });
      for (const subject of ids) await db.insert("failures", { ...failed, subject });
    });
    const scan = () => t.run(async ctx => machines.findDueTimers(await getInternalCtx(machines, ctx), { name: "timers" }));
    const initial = await scan();
    const before = initial.kind === "idle" ? initial.timeoutMs ?? "asleep" : initial.batch.items.length ? "early" : "cleanup";
    vi.advanceTimersByTime(60_000);
    const work = await scan();
    const removed = new Set<string>();
    if (work.kind !== "idle") {
      for (const key of work.batch.stale) removed.add(key.subject);
      await t.run(async ctx => machines.deliverDueTimers(await getInternalCtx(machines, ctx), work.batch));
    }
    const left = await t.run(async ctx => machines.listFailingTimers(await getInternalCtx(machines, ctx)));
    const live = await t.run(ctx => ctx.db.query("jobs").collect());
    const others = left.filter(row => row.machine !== "job").map(row => row.subject).sort();
    observe("worker", {
      before,
      delivered: live.filter(row => row.state.kind === "idle").length,
      jobsLeft: left.filter(row => row.machine === "job").length,
      cleanupProgress: removed.size > 0 && others.length < older,
      preservedOthers: JSON.stringify(others) === JSON.stringify(prior.filter(id => !removed.has(id)).sort()),
    });
  } catch (error) {
    observe("worker", { error: String(error) });
  } finally {
    vi.useRealTimers();
  }
}

oracleProperty<Backlog, ReturnType<typeof predictWork>>({
  id: "timers-cleanup-and-backoff-across-pages",
  owns: ["src/client/machine.ts#findDueTimers", "src/client/machine.ts#deliverDueTimers", "src/component/lib.ts#handler"],
  law: {
    statement: "For every backlog, the worker can clear stale failures while delivering due jobs and it respects each live timer's backoff and pause independently.",
    authority: "README.md Timers and the timers oracle's delivery, failure isolation and retry laws.",
    limits: "One worker mutation after one minute. Preloaded alarm failures simulate an already paused timer. Cleanup order is free.",
  },
  histories: { enumerated: backlogs, states: ["cleanup", "sleep", "paused"] },
  label: p => JSON.stringify(p),
  reached: p => [p.stale ? "cleanup" : p.jobs >= 50 ? "paused" : "sleep"],
  model: predictWork,
  driver: driveWork,
  check: (_p, trace, expected) => differs("worker", workerLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [{
    name: "cleanup starved the due job", law: workerLaw, history: { enumerated: 1 },
    corrupt: trace => trace.map(item => ({ ...item, value: { ...(item.value as object), delivered: 0 } })),
  }],
});
