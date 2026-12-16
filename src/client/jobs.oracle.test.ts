/// <reference types="vite/client" />
/**
 * This oracle owns the jobs that create, send and timer delivery run in
 * machine.ts. It compares calls, committed work and rows at each mutation
 * boundary, including a callback that races a new attempt.
 *
 * ```ts
 * request.create(ctx, fields, { type: "OPEN", dueAt }) // → enqueue, then audit sees the enqueue's write
 * request.send(ctx, id, { type: "COPY" }) // → one job per committed step, after the last link
 * request.send(ctx, id, { type: "RETRY" }) // → no writes survive a throwing job, even if caught
 * advanceTime(t, 60_000) // → the failed expiry gets another try
 * request.trySend(ctx, id, { type: "COMPLETE", attempt: 1 }) // → refused after attempt 2 starts
 * ```
 *
 * Why record the calls if we have the ledger? An ignored branch can run
 * a job too early and still leave no writes. Each enqueue reports every
 * row's attempt, so even a committed job can betray an early flush.
 *
 * For every start, handlers run in order on the inserted row with no
 * previous state, reading it afresh between handlers. For every linked
 * send, only committed transitions contribute jobs, once in step order.
 * For every job exception the catalog builder rolls back even a caught
 * failure, including nested enqueues. These are README "Jobs" and "Links".
 * For every failed expiry, the deadline stays due with the documented
 * backoff until one delivery commits (README "A timer whose step throws").
 * For every completion the application's attempt guard accepts only the
 * current outstanding attempt (README "Calling an outside service").
 *
 * A finite product of link policies, refusal positions and faults predicts
 * the surviving prefix directly. The clock stops after two failed deliveries
 * at most. The callback is a server event. External delivery and provider
 * deduplication are the application's responsibility.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { convexTest } from "convex-test";
import type { GenericId } from "convex/values";
import { vi } from "vitest";
import { advanceTime, getInternalCtx, listHistoryOf, register, runAsInternal } from "../test.js";
import { machines, probe, request, schema } from "./fixtures/oracle.jobs.fixture.js";

const modules = import.meta.glob(["./_generated/*.ts", "./fixtures/oracle.jobs.fixture.ts"]);
const baseAt = 1_700_000_000_000;
const dueAt = baseAt + 1_000;
const authority = 'README.md "The pieces", Jobs and Links';
type Id = GenericId<"requests">;
type Observe = (name: string, value: unknown) => void;

// The probe survives transaction rollback. The ledger is a nested mutation
// and the write count is an ordinary patch, both in the transaction.
function createWorld() {
  const t = convexTest(schema, modules);
  const component = register(t);
  const calls: string[] = [];
  const ids: Id[] = [];
  let shouldFail = (_n: number) => false;
  vi.spyOn(probe, "call").mockImplementation(note => {
    calls.push(note);
    if (shouldFail(calls.length)) throw new Error("enqueue failed");
  });
  const open = (name: string) => t.run(ctx => request.create(ctx, { name, writes: 0 }, { type: "OPEN", dueAt }));
  const complete = (id: Id, attempt: number) =>
    t.run(ctx => runAsInternal(machines, ctx, inner => request.trySend(inner, id, { type: "COMPLETE", attempt })));
  const readLedger = () => t.run(async ctx => (await ctx.db.query("ledger").collect()).map(r => r.note));
  async function prepare(count: number, closed: boolean, fail: (n: number) => boolean) {
    for (const name of "abc".slice(0, count)) ids.push((await open(name)).id);
    if (closed) await complete(ids[count - 1], 1);
    const offset = (await readLedger()).length;
    calls.length = 0;
    shouldFail = fail;
    return async () => {
      const rows = await t.run(async ctx => (await ctx.db.query("requests").collect()).map(r => [r.name, r.state, r.writes]));
      const ledger = (await readLedger()).slice(offset);
      return { calls: [...calls], ledger, rows };
    };
  }
  return { t, ids, component, prepare, complete };
}
type World = ReturnType<typeof createWorld>;
function drive<H>(run: (world: World, plan: H, observe: Observe) => Promise<void>) {
  return async (plan: H, observe: Observe) => {
    vi.useFakeTimers({ now: baseAt });
    try {
      await run(createWorld(), plan, observe);
    } catch (error) {
      observe("unexpected", String(error));
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  };
}
function compareTrace(law: string) {
  return (_plan: unknown, trace: readonly Observation[], expected: unknown) =>
    differs("mutations", law, trace.map(o => o.value), expected) ?? pass;
}
function calibration(law: string, name: string, field: string, wrong: unknown, index = 0) {
  return [{
    law, name, history: { enumerated: index },
    corrupt: (trace: readonly Observation[]) => trace.map(o => ({ ...o, value: { ...(o.value as object), [field]: wrong } })),
  }];
}

const waiting = (attempt: number) => ({ kind: "waiting", attempt, dueAt });
const closed = { kind: "closed" };
const start = ["a/OPEN//1//1/0", "a/OPEN//waiting/waiting/1/1"];
type Step = "OPEN" | "RETRY" | "COPY";
type Plan = { step: Step; count: number; refused: boolean; fault: number };

// A closed leaf refuses. Each intermediate FORWARD requires its child,
// so COPY can keep only its root, whereas RETRY loses the whole chain.
function listSends(): Plan[] {
  return (["COPY", "RETRY"] as const).flatMap(step => [1, 2, 3].flatMap(count =>
    (count === 1 ? [false] : [false, true]).map(refused => ({ step, count, refused, fault: 0 }))));
}
const birth: Plan = { step: "OPEN", count: 1, refused: false, fault: 0 };
const sends = listSends();
const faults = [birth, ...sends.filter(p => !p.refused)].flatMap(p =>
  Array.from({ length: p.step === "OPEN" ? 2 : p.count }, (_, i) => ({ ...p, fault: i + 1 })));

function predictStep({ step, count, refused, fault }: Plan) {
  if (step === "OPEN") return [{
    result: fault ? "enqueue failed" : "waiting",
    calls: start.slice(0, fault || start.length), ledger: fault ? [] : start,
    rows: fault ? [] : [["a", waiting(1), 1]], history: fault ? [] : [["OPEN"]],
  }];
  const names = [..."abc".slice(0, count)];
  const kept = refused ? Number(step === "COPY") : count;
  const attempts = refused ? (kept ? "2" : "1") + "1".repeat(count - 2) + "-" : "2".repeat(count);
  const jobs = names.slice(0, kept).map((name, i) =>
    `${name}/${i ? "FORWARD" : step}/1/2/${names[i - 1] ?? ""}/${attempts}/1`);
  return [{
    result: fault ? "enqueue failed" : kept ? "waiting" : "LINK_REFUSED",
    calls: jobs.slice(0, fault || jobs.length), ledger: fault ? [] : jobs,
    history: names.map((_, i) => {
      if (refused && i === count - 1) return ["OPEN", "COMPLETE"];
      return !fault && i < kept ? ["OPEN", i ? "FORWARD" : step] : ["OPEN"];
    }),
    rows: names.map((name, i) => {
      const version = !fault && i < kept ? 2 : 1;
      return [name, refused && i === count - 1 ? closed : waiting(version), version];
    }),
  }];
}

const driveStep = drive<Plan>(async ({ t, prepare, ids, component }, { step, count, refused, fault }, observe) => {
  const read = await prepare(step === "OPEN" ? 0 : count, refused, n => n === fault);
  vi.spyOn(probe, "targets").mockImplementation(name => {
    const i = "abc".indexOf(name);
    return ids.slice(i + 1, i + 2);
  });
  // A caller that swallows an exception must still lose the transaction.
  const result = await t.run(ctx => runAsInternal(machines, ctx, async inner => {
    try {
      const done = step === "OPEN"
        ? await request.create(inner, { name: "a", writes: 0 }, { type: "OPEN", dueAt })
        : await request.send(inner, ids[0], { type: step });
      return done.to;
    } catch {
      return "caught";
    }
  })).catch((error: { data?: { code?: string }; message: string }) => error.data?.code ?? error.message);
  const history = [];
  for (const { _id } of await t.run(ctx => ctx.db.query("requests").collect())) {
    const facts = await listHistoryOf(t, component, "request", _id);
    history.push(facts.filter(f => f.kind === "step").map(f => f.event));
  }
  observe("step", { result, history, ...await read() });
});
const steps = {
  label: (p: Plan) => `${p.step} length ${p.count} closed ${p.refused} throw ${p.fault}`,
  model: predictStep, driver: driveStep,
};
oracleProperty({
  ...steps, id: "jobs-start-visibility",
  owns: ["src/client/machine.ts#birth", "src/client/machine.ts#flushJobs", "src/client/machine.ts#defineMachine"],
  law: {
    statement: "For every start, each job sees the inserted row and prior writes, with no previous state.",
    authority, limits: "Two handlers, one new row.",
  },
  histories: { enumerated: [birth], states: ["start"] }, reached: () => ["start"],
  check: compareTrace("start visibility"),
  calibrations: calibration("start visibility", "second job sees an old row", "calls", [start[0], "a/OPEN//waiting/waiting/0/1"]),
});
oracleProperty({
  ...steps, id: "jobs-outer-send",
  owns: ["src/client/machine.ts#defineMachine", "src/client/machine.ts#defineMachines", "src/client/machine.ts#flushJobs"],
  law: {
    statement: "For every send, jobs run once in order after all links, omitting refused and discarded branches.",
    authority, limits: "Chains of one to three rows, with a closed or open leaf and either link policy at the root.",
  },
  histories: { enumerated: sends, states: ["committed", "discarded", "rolled back"] },
  reached: p => [!p.refused ? "committed" : p.step === "COPY" ? "discarded" : "rolled back"],
  check: compareTrace("outer send"),
  calibrations: calibration("outer send", "a missing enqueue", "ledger", []),
});
oracleProperty({
  ...steps, id: "jobs-rollback",
  owns: ["src/client/machine.ts#defineMachine", "src/client/machine.ts#exclusive", "src/client/machine.ts#flushJobs", "src/client/machine.ts#defineMachines"],
  law: {
    statement: "For every throwing job, the catalog builder rolls back all writes even if the caller catches the exception.",
    authority, limits: "One throw after a nested enqueue, at each position of a successful chain or start.",
  },
  histories: { enumerated: faults, states: ["start", "sender", "receiver"] },
  reached: p => [p.step === "OPEN" ? "start" : p.fault === 1 ? "sender" : "receiver"],
  check: compareTrace("rollback"),
  calibrations: calibration("rollback", "a nested write survives", "ledger", [start[0]]),
});

// Observe just before each due time as well as on it. A failed delivery
// leaves a failure record but neither a step nor an enqueue.
const retryAt = [dueAt, dueAt + 60_000, dueAt + 360_000];
const expiry = "a/EXPIRE/1/closed/closed/1/1";
function predictTimer(failures: number) {
  return retryAt.slice(0, failures + 1).flatMap((_, i) => [i, i + 1].map(attempts => {
    const done = attempts > failures;
    return {
      calls: Array(attempts).fill(expiry), ledger: done ? [expiry] : [],
      rows: [["a", done ? closed : waiting(1), 1]],
      history: done ? ["OPEN", "EXPIRE"] : ["OPEN"],
      failures: !done && attempts ? [{ attempts, dueAt, retryAt: retryAt[attempts], error: "enqueue failed", event: "EXPIRE" }] : [],
    };
  }));
}
const driveTimer = drive<number>(async ({ t, component, ids, prepare }, failures, observe) => {
  const read = await prepare(1, false, n => n <= failures);
  for (const at of retryAt.slice(0, failures + 1)) {
    for (const now of [at - 1, at]) {
      await advanceTime(t, now - Date.now());
      const history = (await listHistoryOf(t, component, "request", ids[0])).map(f => f.event);
      const failed = await t.run(async ctx => machines.listFailingTimers(await getInternalCtx(machines, ctx)));
      observe("clock", {
        ...await read(), history,
        failures: failed.map(({ attempts, dueAt, retryAt, error, event }) => ({ attempts, dueAt, retryAt, error, event })),
      });
    }
  }
});
oracleProperty({
  id: "jobs-timer-retry",
  owns: ["src/client/machine.ts#defineMachines", "src/client/machine.ts#flushJobs", "src/component/lib.ts#timerFailed", "src/component/lib.ts#handler"],
  law: {
    statement: "For every expiry, a throwing job leaves the original deadline, history and ledger intact until one backoff retry succeeds.",
    authority: 'README.md "A timer whose step throws" and "Jobs".',
    limits: "One due row and zero to two failures before recovery. The timers oracle owns longer backoff and batch ordering.",
  },
  histories: { enumerated: [0, 1, 2], states: ["immediate", "one minute", "five minutes"] },
  label: n => `${n} failures`, reached: n => [["immediate", "one minute", "five minutes"][n]],
  model: predictTimer, driver: driveTimer, check: compareTrace("timer retry"),
  calibrations: calibration("timer retry", "missing backoff record", "failures", [], 2),
});

// All callback sequences of length two over past, current and future keys,
// including a duplicate success. A matching earlier reply closes the row.
type Replies = { attempt: number; replies: number[] };
const replies = [1, 2, 3].flatMap(attempt => {
  const keys = [attempt - 1, attempt, attempt + 1];
  return keys.flatMap(a => keys.map(b => ({ attempt, replies: [a, b] })));
});
function predictReplies({ attempt, replies }: Replies) {
  const match = replies.indexOf(attempt);
  const audit = `a/COMPLETE/${attempt}/closed/closed/${attempt}/${attempt}`;
  return replies.map((_, i) => {
    const done = match !== -1 && match <= i;
    const result = i === match ? "done" : done ? "NOT_ACCEPTED" : "GUARD_BLOCKED";
    return { result, calls: done ? [audit] : [], ledger: done ? [audit] : [], rows: [["a", done ? closed : waiting(attempt), attempt]] };
  });
}
const driveReplies = drive<Replies>(async ({ t, ids, complete, prepare }, { attempt, replies }, observe) => {
  const read = await prepare(1, false, () => false);
  for (let i = 1; i < attempt; i++) await t.run(ctx => request.send(ctx, ids[0], { type: "RETRY" }));
  const before = await read();
  for (const key of replies) {
    const result = await complete(ids[0], key);
    const { calls, ledger, rows } = await read();
    observe("reply", {
      result: result.status === "done" ? result.status : result.code,
      calls: calls.slice(before.calls.length), ledger: ledger.slice(before.ledger.length), rows,
    });
  }
});
oracleProperty({
  id: "jobs-current-completion",
  owns: ["src/client/machine.ts#defineMachine", "src/client/machine.ts#flushJobs"],
  law: {
    statement: "For every pair of completions with an attempt guard, only the first current reply closes the request and runs its job.",
    authority: 'README.md "Calling an outside service", "Guards" and "Jobs".',
    limits: "The app supplies the guard. Three attempts, two callbacks and keys within one of the current attempt.",
  },
  histories: { enumerated: replies, states: ["stale", "current", "duplicate"] },
  label: p => `attempt ${p.attempt} replies ${p.replies.join(",")}`,
  reached: p => [p.replies.every(n => n === p.attempt) ? "duplicate" : p.replies.includes(p.attempt) ? "current" : "stale"],
  model: predictReplies, driver: driveReplies, check: compareTrace("current reply"),
  calibrations: calibration("current reply", "a stale reply persisted", "ledger", ["stale"]),
});
