/// <reference types="vite/client" />
/**
 * This oracle owns the deadline timers' promise: when each timer fires, what
 * a step does to the deadlines the library owns, what a failing delivery
 * leaves, and when the loop sleeps. It owns the timer rules `defineMachine`
 * checks, `wake`, `fire` and the timer handlers in `src/client/machine.ts`,
 * and the failure records in `src/component/lib.ts`.
 *
 * ```ts
 * await job.send(ctx, id, { type: "SET", dueBy: -1_000 })  // → DUE fires at once, like any past deadline: 0 and -0 too
 * await advanceTime(t, dueBy - Date.now() - 1)               // → nothing yet; 1 ms later DUE fires, once
 * defineMachine(schema, { states: { pair: { timers: { A: { at: "aBy" }, B: { at: "aBy" } } } } }) // → throws: each timer needs its own field
 * await advanceTime(t, 60_000)                               // → a broken row's DUE record: attempts 2, next try 5 minutes on
 * await t.mutation(retryFailingTimers, { machine: "job" })   // → how many records it cleared, and the loop tries them now
 * ```
 *
 * Why must a deadline of -1000 fire at once, when the loop only ever looks
 * for numbers at or before now? It never sees a row, only an index range, so
 * a number the range leaves out is a deadline nobody delivers, though
 * `inspect` shows it. And why can't two timers share a field? A timer's
 * deadline is only its field: one number for two timers fires one of them at
 * the other's time, and the other never.
 *
 * Three moving parts. The run: what the loop finds due, up to 25, the most
 * overdue first, skipping a row waiting for its retry and a timer with 50
 * rows failing. The record: one per row and timer, with its attempts, its
 * error and its next try, kept until a delivery gets through,
 * `retryFailingTimers` clears it, or a run sees the row no longer holds that
 * deadline. The sleep: after a run with nothing to do, until the earliest
 * deadline or retry, at most 7 days, or with neither, until a ping.
 *
 * The laws, over every history of steps, raw writes, clock moves and
 * operator calls. Delivery timing (README Timers: "fires at or after its
 * deadline, never before, and once"; spec p1-p3, p6): already past, it fires
 * as soon as the loop is told, whatever the number (decision by Mike Cann
 * (GitHub mikecann), 2026-12-10). Deadlines the library owns (README `{ at,
 * after }`): set to now + `after` on entering, re-armed from the delivery by
 * the timer's own firing, kept by any other step that stays, and one field
 * per timer (decision by Mike Cann (GitHub mikecann), 2026-12-10). A failing
 * delivery (README "A timer whose step throws"): the row stays, the batch
 * goes on, and failures count from one for each deadline. A different
 * deadline starts over even if already due (failure.dueAt in
 * src/component/schema.ts). Order and
 * isolation (spec p7). Sleeping and waking (spec p4-p5). A broken law shows
 * as a row still waiting past its deadline, a timer fact early or twice, a
 * deadline that moved, a record whose count or next try is off, or a loop
 * asleep with something owed.
 *
 * Two machines with one set of rules on two tables
 * (fixtures/oracle.timers.machines.fixture.ts): `ticking` holds TICK's
 * repeating deadline and DUE's leaving one, both the library's; `waiting`
 * holds DUE at a number its effect copies from the event, so a history picks
 * it. Each row's `mode` makes its timer steps throw or stay due. The model
 * is a step function over rows, records and the loop's next run, and never
 * reads production. The driver runs each history on a fresh convex-test with
 * fake time, settling the clock after each step, and records every row,
 * record and timer fact with its time, and the loop's scheduled run. A history
 * can also hand the loop's worker mutation a stale batch, as one built from
 * an older snapshot reaches it after the row changed. Each law compares its
 * part of that at every checkpoint, and fails on production throwing at a
 * legal step, or on a loop that runs over 100 times at one instant, or 5,000
 * in a step, without sleeping.
 *
 * Limits: a delivery's time is checked exactly, as the later of its deadline
 * and the loop's next run, where a ping keeps a run already due within the
 * Batch Worker's 1 s threshold (spec RUN_THRESHOLD and its ping action); the
 * fake clock has no other lag. Two deadlines due at one instant are never a
 * row's two timers, nor tied at a run's 25th place where it would show: no
 * law orders them, and the model refuses such a history. NaN and ±Infinity
 * are refused at write, and aren't generated. Raw writes put a row only in
 * idle or waiting. A still-due record's error is checked only as text other
 * than a throwing effect's. A stale batch's item is flagged failing exactly
 * when its row and timer has a record, as the loop's query flags it. How many
 * pings a step sends, other facts, and the monitor job aren't checked.
 */
import { convexTest, type TestConvex } from "convex-test";
import { defineSchema, defineTable, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import fc from "fast-check";
import { vi } from "vitest";
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import { getInternalCtx, listWorkerJobs, register, runLoopOnce } from "../test.js";
import { defineMachine } from "./machine.js";
import schema from "./fixtures/oracle.timers.schema.fixture.js";
import { alarm, BROKEN, END_MS, job, TICK_MS, timedMachines } from "./fixtures/oracle.timers.machines.fixture.js";

// ------------------------------------------------------------------ The law's numbers
//
// Each from the README or the spec, never from production's `timerLimits`.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BATCH = 25; // "The loop delivers up to 25 rows a run"
const FAILING_CAP = 50; // "Once 50 rows are failing on one timer in one state"
const MAX_SLEEP = 7 * DAY; // "at most 7 days at a time"
// "after 1 minute, then 5, 25 and 125, then every 6 hours"
const BACKOFF = [1, 5, 25, 125, 360].map((minutes) => minutes * MINUTE);
const backoff = (attempts: number) => BACKOFF[Math.min(attempts, BACKOFF.length) - 1];
const BASE = 1_700_000_000_000;
// The Batch Worker's running threshold: a sleep this short keeps the loop running, and a ping then leaves its run where
// it is, as does a ping when the run is due sooner than this (spec/timers.qnt RUN_THRESHOLD, the ping action).
const RUN_THRESHOLD = 1_000;

// ------------------------------------------------------------------ Histories
//
// A history is the two timers of a load-time state, a few rows (each a
// machine, a mode, and how it's born), and a list of actions. Rows are indexes
// into `rows`, taken modulo its length. Deadlines are tags, each a number at
// the moment it is written: three absolute ones below or at zero, the rest
// around now, out to beyond the longest sleep.

// The first is what a failing history shrinks to, so it's an ordinary one.
const DUES = {
  minute: (now: number) => now + MINUTE,
  second: (now: number) => now + 1_000,
  soon: (now: number) => now + 1,
  now: (now: number) => now,
  justPast: (now: number) => now - 1,
  past: (now: number, jitter: number) => now - MINUTE - jitter,
  hour: (now: number) => now + 60 * MINUTE,
  far: (now: number) => now + 8 * DAY,
  zero: () => 0,
  negativeZero: () => -0,
  negative: () => -1_000,
} as const;
type DueTag = keyof typeof DUES;
const DUE_TAGS = Object.keys(DUES) as DueTag[];
// No two sums of a dozen of these make 90 seconds, so a row's TICK (re-armed from its delivery) never meets its DUE.
const ADVANCES = [0, 1, 999, 1_000, 59_999, MINUTE, 5 * MINUTE, 60 * MINUTE, 6 * 60 * MINUTE, 7 * DAY] as const;
const MACHINES = ["job", "alarm"] as const;
const STATES = ["idle", "ticking", "waiting"] as const;
type MachineName = (typeof MACHINES)[number];
type Kind = (typeof STATES)[number];
type Mode = "ok" | "broken" | "stuck";
type Born = "idle" | "ticking" | "waiting" | "raw idle" | "raw waiting";
type Op = "send" | "advance" | "mode" | "raw" | "wake" | "once" | "retry" | "purge" | "stale";
type UserEvent = "START" | "SET" | "POKE" | "STOP";
type RowSpec = { machine: MachineName; mode: Mode; born: Born; due: DueTag; jitter: number };
type Act = {
  op: Op;
  row: number;
  event: UserEvent;
  due: DueTag;
  ms: (typeof ADVANCES)[number];
  mode: Mode;
  to: "idle" | "waiting";
  // A filter of retryFailingTimers: "-" leaves that key out.
  retryMachine: "-" | MachineName;
  retryState: "-" | Kind;
  retryEvent: "-" | "TICK" | "DUE";
  // A stale batch's item for the row: the state and timer it names (its deadline is `due`).
  staleState: Kind;
  staleEvent: "TICK" | "DUE";
};
type Pair = { a: "aBy" | "bBy"; b: "aBy" | "bBy"; aAfter: boolean; bAfter: boolean };
type History = { pair: Pair; rows: RowSpec[]; acts: Act[] };

const weighted = <const T extends string>(...choices: [T, number][]) => fc.oneof(...choices.map(([value, weight]) => ({ arbitrary: fc.constant(value), weight })));
const rowArb = fc.record({
  machine: fc.constantFrom(...MACHINES),
  mode: weighted<Mode>(["ok", 4], ["broken", 1], ["stuck", 1]),
  born: fc.constantFrom<Born>("idle", "ticking", "waiting", "raw idle", "raw waiting"),
  due: fc.constantFrom(...DUE_TAGS),
  jitter: fc.nat({ max: 60 }),
});
const actArb = fc.record({
  op: weighted<Op>(["advance", 4], ["send", 4], ["mode", 1], ["raw", 1], ["wake", 1], ["once", 1], ["retry", 1], ["purge", 1], ["stale", 1]),
  row: fc.nat({ max: 59 }),
  event: fc.constantFrom<UserEvent>("START", "SET", "POKE", "STOP"),
  due: fc.constantFrom(...DUE_TAGS),
  ms: fc.constantFrom(...ADVANCES),
  mode: fc.constantFrom<Mode>("ok", "broken", "stuck"),
  to: fc.constantFrom("idle" as const, "waiting" as const),
  retryMachine: fc.constantFrom("-" as const, ...MACHINES),
  retryState: fc.constantFrom("-" as const, ...STATES),
  retryEvent: fc.constantFrom("-" as const, "TICK" as const, "DUE" as const),
  staleState: fc.constantFrom(...STATES),
  staleEvent: fc.constantFrom("DUE" as const, "TICK" as const),
});
const historyArb: fc.Arbitrary<History> = fc.record({
  pair: fc.record({ a: fc.constantFrom("aBy" as const, "bBy" as const), b: fc.constantFrom("bBy" as const, "aBy" as const), aAfter: fc.boolean(), bAfter: fc.boolean() }),
  rows: fc.array(rowArb, { minLength: 1, maxLength: 60 }),
  acts: fc.array(actArb, { minLength: 1, maxLength: 40 }),
});

// ------------------------------------------------------------------ The plan
//
// Legality lives here: each action's deadline is a number at the clock's time
// then (the clock moves only by `advance`), and nothing is done to a row once
// it is purged, as its ID is gone, but for a stale batch's item, which the
// loop may hold for a row purged since it looked.

type Filter = { machine?: string; state?: string; event?: string };
type PlanRow = { name: string; machine: MachineName; mode: Mode; born: Born; due: number };
type Step =
  | { op: "send"; row: string; event: UserEvent; dueBy: number }
  | { op: "advance"; ms: number }
  | { op: "mode"; row: string; mode: Mode }
  | { op: "raw"; row: string; to: "idle" | "waiting"; dueBy: number }
  | { op: "wake" }
  | { op: "once" }
  | { op: "retry"; filter: Filter }
  | { op: "purge"; row: string }
  | { op: "stale"; row: string; state: Kind; event: "TICK" | "DUE"; dueAt: number };
type Plan = { pair: Pair; rows: PlanRow[]; steps: (Step & { now: number })[] };

function resolve(history: History): Plan {
  const rows = history.rows.map((spec, index): PlanRow => ({ name: `r${index}`, machine: spec.machine, mode: spec.mode, born: spec.born, due: DUES[spec.due](BASE, spec.jitter) }));
  const purged = new Set<string>();
  let now = BASE;
  const steps: Plan["steps"] = [];
  for (const act of history.acts) {
    const row = rows[act.row % rows.length].name;
    const at = now;
    if (["send", "mode", "raw", "purge"].includes(act.op) && purged.has(row)) continue;
    if (act.op === "send") steps.push({ op: "send", row, event: act.event, dueBy: DUES[act.due](now, 0), now: at });
    if (act.op === "advance") {
      now += act.ms;
      steps.push({ op: "advance", ms: act.ms, now: at });
    }
    if (act.op === "mode") steps.push({ op: "mode", row, mode: act.mode, now: at });
    if (act.op === "raw") steps.push({ op: "raw", row, to: act.to, dueBy: DUES[act.due](now, 0), now: at });
    if (act.op === "wake" || act.op === "once") steps.push({ op: act.op, now: at });
    if (act.op === "retry") {
      const filter: Filter = {};
      if (act.retryMachine !== "-") filter.machine = act.retryMachine;
      if (act.retryState !== "-") filter.state = act.retryState;
      if (act.retryEvent !== "-") filter.event = act.retryEvent;
      steps.push({ op: "retry", filter, now: at });
    }
    if (act.op === "purge") {
      purged.add(row);
      steps.push({ op: "purge", row, now: at });
    }
    if (act.op === "stale") steps.push({ op: "stale", row, state: act.staleState, event: act.staleEvent, dueAt: DUES[act.due](now, 0), now: at });
  }
  return { pair: history.pair, rows, steps };
}

// ------------------------------------------------------------------ The model
//
// A pure step function (model style 4) over the rows, the failure records and
// the loop's next run. Its rules, each a sentence of a law or of the fixture:
// - a step entering ticking sets tickBy and endBy to now + their `after`; TICK
//   re-arms only tickBy, from its delivery; any other step that stays keeps
//   both, whatever its effect returned (law 2);
// - a step that enters a timed state or changes a deadline tells the loop, as
//   `wakeTimerLoop` and `retryFailingTimers` do: it runs at once, unless a run
//   is already due within 1 s, or the loop last slept that short (laws 1, 5;
//   spec RUN_THRESHOLD, added from the spec, not the README);
// - a run finds every deadline at or before now, whatever the number, on a
//   timer with fewer than 50 records (counted as the run starts), skipping a
//   row whose record holds that deadline with its next try still ahead; it
//   delivers the 25 most overdue, then clears the records whose row no longer
//   holds their deadline (laws 1, 3, 4);
// - a delivery whose row moved on is skipped; one that throws, or leaves the
//   deadline still past, leaves the row and its history, and counts one more
//   attempt for this deadline, its next try after the backoff
//   (law 3); one that gets through clears its record (law 3);
// - a run that found work runs again at once; one that didn't sleeps until the
//   earliest deadline or retry on a timer not paused, at most 7 days, or with
//   neither, until told (law 5).
// Added, not found: "set" is read as entering a timed state or changing a
// deadline's number, so a step that writes the same number again doesn't tell
// the loop.
// The fixture's rules: `broken` throws in each timer step, `stuck` stays in
// waiting on DUE with its deadline, and each user event goes where the rules
// say. Two deadlines due at the same instant on one row, or tied at a run's
// 25th place, would need an order no law gives: the model refuses them.

type TimerRule = { event: "TICK" | "DUE"; at: "tickBy" | "endBy" | "dueBy"; after?: number };
const TIMERS: Record<Kind, TimerRule[]> = {
  idle: [],
  ticking: [
    { event: "TICK", at: "tickBy", after: TICK_MS },
    { event: "DUE", at: "endBy", after: END_MS },
  ],
  waiting: [{ event: "DUE", at: "dueBy" }],
};
const TAKES: Record<Kind, UserEvent[]> = { idle: ["START", "SET"], ticking: ["POKE", "STOP", "SET"], waiting: ["SET", "POKE", "STOP", "START"] };
type RowState = { kind: "idle" } | { kind: "ticking"; tickBy: number; endBy: number } | { kind: "waiting"; dueBy: number };
type Fact = { event: string; from: string; to: string; at: number };
type FailureView = { machine: string; row: string; state: string; event: string; dueAt: number; error: string; attempts: number; retryAt: number };
type World = { rows: Record<string, RowState | null>; failures: FailureView[]; facts: Record<string, Fact[]>; loop?: number[]; spun?: string; threw?: string };
type Checkpoint = { name: string; kind: "settled" | "once"; world: World; result: unknown; failing: string[] };
type Definition = { loaded: true } | { refused: { timers: string[]; field: string } };
type Expected = { definition: Definition; checkpoints: Checkpoint[]; reach: string[] };

const STILL_DUE = "still due"; // a record's error when the step left its deadline past: its wording is production's
const keyOf = (item: { machine: string; row: string; state: string; event: string }) => `${item.machine} ${item.row} ${item.state} ${item.event}`;
const timerOf = (item: { machine: string; state: string; event: string }) => `${item.machine} ${item.state} ${item.event}`;
const deadlineOf = (state: RowState | null, rule: TimerRule) => (state as Record<string, number> | null)?.[rule.at];

function model(plan: Plan): Expected {
  const reach = new Set<string>();
  const pairShared = plan.pair.a === plan.pair.b;
  if (pairShared) reach.add("two timers at one field refused");
  if (pairShared && !plan.pair.aAfter && !plan.pair.bAfter) reach.add("two timers at one field, neither with after");
  if (!pairShared) reach.add("two timers at two fields loaded");
  const definition: Definition = pairShared ? { refused: { timers: ["A", "B"], field: plan.pair.a } } : { loaded: true };

  let now = BASE;
  let nextRun: number | null = null;
  let registered = false;
  let running = false; // the loop's status: running (a ping keeps its next run) or idle (a ping wakes it)
  let trigger: "step" | "wake" | "loop" = "loop";
  let cappedWake: number | null = null; // a 7-day sleep's end, while it's the loop's next run
  let capped = false; // whether the loop has slept 7 days in this history
  const rows = new Map<string, { machine: MachineName; mode: Mode; state: RowState | null }>();
  const records = new Map<string, Omit<FailureView, "error"> & { error: string }>();
  const facts: Record<string, Fact[]> = {};
  const raws = new Set<string>(); // deadlines written raw: `${row} ${dueBy}`
  const watched = new Map<string, number>(); // deadlines seen pending 1 ms before they fall due
  let pausedSeen = new Set<string>();

  const deadlines = (name: string) => {
    const row = rows.get(name)!;
    if (!row.state) return [];
    return TIMERS[row.state.kind].map((rule) => ({ machine: row.machine, row: name, state: row.state!.kind, event: rule.event, dueAt: deadlineOf(row.state, rule)!, rule }));
  };
  const counts = () => {
    const count = new Map<string, number>();
    for (const record of records.values()) count.set(timerOf(record), (count.get(timerOf(record)) ?? 0) + 1);
    return count;
  };
  const holds = (record: { machine: string; row: string; state: string; event: string; dueAt: number }) =>
    deadlines(record.row).some((item) => item.state === record.state && item.event === record.event && item.dueAt === record.dueAt);
  // A ping registers the loop, or wakes it to run now, unless it's running or already due within the threshold.
  const ping = () => {
    if (registered && nextRun === null) reach.add("woken from full sleep");
    const keep = registered && nextRun !== null && (running || nextRun < now + RUN_THRESHOLD);
    if (keep && nextRun! > now) reach.add("a ping kept a run due within a second");
    if (!keep) nextRun = now;
    registered = true;
    running = true;
  };
  // After a run: at once again if it found work; else asleep, running still if that's within the threshold.
  const next = (work: boolean) => {
    const wake = work ? now : sleep();
    running = wake !== null && wake - now <= RUN_THRESHOLD;
    return wake;
  };

  // One item's delivery at `now`, flagged when the loop saw a record for its row and timer: skipped unless the row
  // holds that deadline, in that state, and it has passed; a failure counts on the record; a flagged one that gets
  // through, or is skipped, clears it.
  type Item = { machine: string; row: string; state: string; event: string; dueAt: number };
  function deliver(item: Item, flagged: boolean): "skipped" | "failed" | "ok" {
    const row = rows.get(item.row)!;
    const key = keyOf(item);
    const current = deadlines(item.row).find((each) => each.state === item.state && each.event === item.event);
    if (!current || current.dueAt !== item.dueAt || item.dueAt > now) {
      if (flagged) records.delete(key);
      return "skipped";
    }
    if (item.dueAt < 0 || Object.is(item.dueAt, -0)) reach.add(Object.is(item.dueAt, -0) ? "a deadline of -0 delivered" : "a deadline below zero delivered");
    if (Object.is(item.dueAt, 0)) reach.add("a deadline of 0 delivered");
    if (capped && item.dueAt === now && item.dueAt - MAX_SLEEP > BASE) reach.add("a deadline beyond the 7-day sleep delivered on time");
    if (item.dueAt < now && trigger === "step") reach.add("an overdue deadline delivered when a step told the loop");
    if (raws.has(`${item.row} ${item.dueAt}`)) reach.add(trigger === "wake" ? "a raw-written deadline delivered after wakeTimerLoop" : "a raw-written deadline the loop found on its own");
    if (watched.get(`${item.row} ${item.event}`) === item.dueAt && item.dueAt === now) reach.add("a deadline delivered at its time, not 1 ms before");
    const before = row.state!;
    let next: RowState | undefined;
    let error: string | undefined;
    if (row.mode === "stuck" && before.kind === "waiting") error = STILL_DUE;
    else if (row.mode === "broken") error = BROKEN;
    else if (before.kind === "ticking" && item.event === "TICK") next = { kind: "ticking", tickBy: now + TICK_MS, endBy: before.endBy };
    else next = { kind: "idle" };
    if (error !== undefined) {
      const previous = records.get(key);
      const moved = previous && previous.dueAt !== item.dueAt;
      if (moved) reach.add("a new deadline already due starts at one");
      const attempts = !previous || moved ? 1 : previous.attempts + 1;
      if (attempts > BACKOFF.length) reach.add("a try after the fifth waits 6 hours");
      reach.add(error === BROKEN ? "a delivery threw" : "a delivery left its deadline past");
      records.set(key, { machine: item.machine, row: item.row, state: item.state, event: item.event, dueAt: item.dueAt, error, attempts, retryAt: now + backoff(attempts) });
      return "failed";
    }
    if (flagged && records.get(key)!.dueAt === item.dueAt) reach.add("healed at its next try");
    if (flagged) records.delete(key);
    row.state = next!;
    (facts[item.row] ??= []).push({ event: item.event, from: before.kind, to: next!.kind, at: now });
    if (before.kind === "ticking" && item.event === "TICK") reach.add("TICK re-armed its own field and kept DUE's");
    if (before.kind === "ticking" && item.event === "DUE") reach.add("DUE left ticking");
    return "ok";
  }

  // One run of the loop at `now`: whether it found work.
  function run(single = false): { work: boolean; delivered: number; eligible: number } {
    const count = counts();
    const paused = (timer: string) => (count.get(timer) ?? 0) >= FAILING_CAP;
    for (const [timer, n] of count) {
      if (n >= FAILING_CAP) pausedSeen.add(timer);
      else if (pausedSeen.has(timer)) reach.add("a paused timer resumed");
      if (n === FAILING_CAP - 1) reach.add("49 failing on one timer, not paused");
      if (n >= FAILING_CAP) reach.add("50 failing: the timer paused");
    }
    pausedSeen = new Set([...pausedSeen].filter((timer) => paused(timer)));
    const flagged = new Set(records.keys());
    const due = [...rows.keys()]
      .flatMap(deadlines)
      .filter((item) => {
        if (item.dueAt > now) return false;
        if (paused(timerOf(item))) {
          if (!records.has(keyOf(item))) reach.add("a healthy row waited on a paused timer");
          return false;
        }
        const record = records.get(keyOf(item));
        return !(record && record.dueAt === item.dueAt && record.retryAt > now);
      })
      .sort((a, b) => a.dueAt - b.dueAt);
    // Deadlines tied across the 25th place: which go now is open, so only a history where it can't show is legal.
    const tied = due.length > BATCH && due[BATCH - 1].dueAt === due[BATCH].dueAt ? due.filter((item) => item.dueAt === due[BATCH].dueAt) : [];
    if (tied.length && single) throw new Error("model: deadlines tie at a single run's 25th place, which no law orders");
    const items = due.slice(0, BATCH);
    for (const [index, item] of items.entries())
      if (items.some((other, at) => at !== index && other.row === item.row && other.dueAt === item.dueAt)) throw new Error(`model: ${item.row}'s two deadlines fall due together, which no law orders`);
    const sent = new Set(items.map(keyOf));
    const stale = [...records.values()].filter((record) => !sent.has(keyOf(record)) && !holds(record));
    if (!items.length && !stale.length) return { work: false, delivered: 0, eligible: 0 };
    let [ok, failed] = [0, 0];
    for (const item of items) {
      const outcome = deliver(item, flagged.has(keyOf(item)));
      if (single && outcome === "ok" && flagged.has(keyOf(item))) reach.add("a failing row's new deadline delivered in a single run, its record cleared by it");
      if (outcome === "failed") failed++;
      if (outcome !== "ok") continue;
      ok++;
      for (const timer of count.keys())
        if (paused(timer) && timer !== timerOf(item)) {
          const [machine, state, event] = timer.split(" ");
          if (item.machine !== machine) reach.add("another machine's timer fired while one was paused");
          else if (item.event === event && item.state !== state) reach.add("the same event in another state fired while one was paused");
        }
    }
    if (ok && failed) reach.add("a failure beside a delivery in one run");
    // A tie left behind is delivered next run, at this instant, as it would have been now, unless its timer just paused.
    if (tied.some((item) => (counts().get(timerOf(item)) ?? 0) >= FAILING_CAP)) throw new Error("model: deadlines tied at the 25th place, and the timer paused between them");
    for (const record of stale) {
      const row = rows.get(record.row)!;
      reach.add(!row.state ? "a purged row's record cleared" : row.state.kind === record.state ? "a record cleared as its new deadline is ahead" : "a record cleared as the row left its state");
      records.delete(keyOf(record));
    }
    return { work: true, delivered: items.length, eligible: due.length };
  }

  // After a run with nothing to do: when the loop runs next, or null when nothing is owed.
  function sleep(): number | null {
    const count = counts();
    const paused = (timer: string) => (count.get(timer) ?? 0) >= FAILING_CAP;
    let wake = Infinity;
    let retry = false;
    for (const name of rows.keys())
      for (const item of deadlines(name)) {
        if (item.dueAt <= now) continue;
        if (!paused(timerOf(item))) wake = Math.min(wake, item.dueAt);
        else if (!records.has(keyOf(item))) reach.add("a healthy deadline ahead on a paused timer left out of the sleep");
      }
    for (const record of records.values())
      if (!paused(timerOf(record)) && holds(record) && record.retryAt < wake) {
        wake = record.retryAt;
        retry = true;
      }
    if (wake === Infinity) {
      reach.add("fully asleep: nothing scheduled");
      return null;
    }
    if (retry) reach.add("asleep until a retry");
    if (wake - now > MAX_SLEEP) {
      capped = true;
      cappedWake = now + MAX_SLEEP;
      return cappedWake;
    }
    return wake;
  }
  function settle() {
    for (let runs = 0; nextRun !== null && nextRun <= now; runs++) {
      if (runs > 10_000) throw new Error("model: the loop never settles");
      const { work } = run();
      if (!work && now === cappedWake) reach.add("slept 7 days, then again");
      nextRun = next(work);
      trigger = "loop";
    }
  }
  function advance(ms: number) {
    const until = now + ms;
    settle();
    while (nextRun !== null && nextRun <= until) {
      now = nextRun;
      settle();
    }
    now = until;
  }
  // Remembers the deadlines pending at this instant that fall due 1 ms on.
  function watch() {
    for (const name of rows.keys()) for (const item of deadlines(name)) if (item.dueAt === now + 1) watched.set(`${name} ${item.event}`, item.dueAt);
  }
  // A step's new state, and whether it set a deadline: entered a timed state, or changed one.
  function setState(name: string, next: RowState) {
    const row = rows.get(name)!;
    const before = row.state;
    row.state = next;
    const changed = TIMERS[next.kind].some((rule) => before?.kind !== next.kind || deadlineOf(before, rule) !== deadlineOf(next, rule));
    return changed && TIMERS[next.kind].length > 0;
  }
  const view = (): World => ({
    rows: Object.fromEntries([...rows].map(([name, row]) => [name, row.state && { ...row.state }])),
    failures: [...records.values()].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)).map((record) => ({ ...record })),
    facts: Object.fromEntries(Object.entries(facts).map(([name, list]) => [name, list.map((fact) => ({ ...fact }))])),
    loop: nextRun === null ? [] : [nextRun],
  });
  const checkpoint = (name: string, kind: Checkpoint["kind"], result: unknown): Checkpoint => ({ name, kind, world: view(), result, failing: [...new Set([...records.values()].map((record) => record.row))] });

  // The setup: every row born in one mutation, a step's birth telling the loop when it sets a deadline.
  let told = false;
  for (const spec of plan.rows) {
    rows.set(spec.name, { machine: spec.machine, mode: spec.mode, state: null });
    const raw = spec.born.startsWith("raw ");
    const kind = spec.born.replace("raw ", "") as Kind;
    const state: RowState = kind === "idle" ? { kind } : kind === "ticking" ? { kind, tickBy: now + TICK_MS, endBy: now + END_MS } : { kind, dueBy: spec.due };
    if (raw) {
      rows.get(spec.name)!.state = state;
      if (kind === "waiting") raws.add(`${spec.name} ${spec.due}`);
      continue;
    }
    if (kind !== "idle") reach.add(kind === "ticking" ? "born ticking" : "born into a timed state");
    if (setState(spec.name, state)) told = true;
  }
  if (told) {
    trigger = "step";
    ping();
  }
  settle();
  watch();
  const checkpoints = [checkpoint("setup", "settled", null)];

  for (const [index, step] of plan.steps.entries()) {
    let result: unknown = null;
    let kind: Checkpoint["kind"] = "settled";
    if (step.op === "send") {
      const row = rows.get(step.row)!;
      const from = row.state!.kind;
      if (!TAKES[from].includes(step.event)) result = { status: "rejected", code: "NOT_ACCEPTED" };
      else {
        const state = row.state!;
        const next: RowState =
          step.event === "START" ? { kind: "ticking", tickBy: now + TICK_MS, endBy: now + END_MS } : step.event === "SET" ? { kind: "waiting", dueBy: step.dueBy } : step.event === "STOP" ? { kind: "idle" } : { ...state };
        const pending = deadlines(step.row).filter((item) => item.dueAt > now);
        if (pending.length && next.kind !== from) reach.add("a row left its state before its deadline");
        if (pending.length && next.kind === from && from === "waiting" && step.event === "SET" && (next as { dueBy: number }).dueBy !== (state as { dueBy: number }).dueBy) reach.add("a deadline moved before it was due");
        if (from === "ticking" && step.event === "POKE") reach.add("POKE kept both deadlines");
        if (step.event === "START") reach.add("entered ticking by a step");
        if (setState(step.row, next)) {
          trigger = "step";
          ping();
        }
        result = { status: "done", from, to: next.kind };
      }
    }
    if (step.op === "mode") rows.get(step.row)!.mode = step.mode;
    if (step.op === "raw") {
      rows.get(step.row)!.state = step.to === "idle" ? { kind: "idle" } : { kind: "waiting", dueBy: step.dueBy };
      if (step.to === "waiting") raws.add(`${step.row} ${step.dueBy}`);
    }
    if (step.op === "purge") rows.get(step.row)!.state = null;
    if (step.op === "stale") {
      // A batch the loop built from an older snapshot, handed to its worker mutation after the row changed. Its item is
      // flagged failing when the row and timer has a record, as the loop's query flags it. It is delivered only if the
      // row still holds that deadline, in that state, and it has passed, as the loop's own would be; else skipped, and a
      // flagged one's record clears (spec loopRun: "a skipped item that was failing: resolved"). The worker mutation
      // doesn't tell the loop: it runs under the loop, which looks again after it.
      const row = rows.get(step.row)!;
      const item = { machine: row.machine, row: step.row, state: step.state, event: step.event, dueAt: step.dueAt };
      const flagged = records.has(keyOf(item));
      const before = row.state;
      const held = deadlines(step.row).some((each) => each.state === step.state && each.event === step.event && each.dueAt === step.dueAt);
      const outcome = deliver(item, flagged);
      if (outcome !== "skipped") reach.add("a stale batch's item still held and due, delivered");
      else if (!before) reach.add("a stale item for a purged row skipped");
      else if (held) reach.add("a stale item not yet due skipped");
      else if (before.kind !== step.state) reach.add("a stale item for a state the row left skipped");
      else reach.add("a stale item for a deadline the row no longer holds skipped");
      if (outcome === "skipped" && flagged) reach.add("a failing stale item skipped: its record cleared");
    }
    if (step.op === "wake" || step.op === "once") {
      trigger = "wake";
      ping();
    }
    if (step.op === "retry") {
      const matching = [...records.values()].filter((record) => Object.entries(step.filter).every(([key, value]) => record[key as keyof FailureView] === value));
      for (const record of matching) records.delete(keyOf(record));
      reach.add(`retried with { ${Object.keys(step.filter).join(", ")} }`);
      if (matching.length) reach.add("a record cleared by retryFailingTimers");
      result = { retried: matching.length };
      trigger = "wake";
      ping();
    }
    if (step.op === "once") {
      kind = "once";
      // One run, if the ping put one at this instant: a run it kept for later is still to come.
      if (nextRun === now) {
        const { work, delivered, eligible } = run(true);
        if (eligible > BATCH) reach.add("26 due: the 25 most overdue in one run");
        else if (delivered === BATCH) reach.add("25 due in one run");
        nextRun = next(work);
      }
    } else if (step.op === "advance") advance(step.ms);
    else settle();
    trigger = "loop";
    watch();
    checkpoints.push(checkpoint(`step ${index}`, kind, result));
  }
  return { definition, checkpoints, reach: [...reach] };
}

// ------------------------------------------------------------------ The driver
//
// A fresh convex-test per history, with the component registered as an app
// has it, and fake time from BASE. Each step runs, then the clock settles
// (`advanceTime`, which runs every scheduled function due on the way at its
// time), except `once`: wakeTimerLoop, then exactly one run of the loop. At
// each checkpoint it reads every row by name, the failure records, the timer
// facts with their times, and, once settled, the loop's scheduled run (the
// worker's `loop:loop`; its monitor is the worker's own). The load-time check
// calls `defineMachine` on a schema of its own, and records whether it threw.

const modules = import.meta.glob(["./_generated/*.ts", "./fixtures/oracle.timers.*.fixture.ts"]);
type Test = TestConvex<typeof schema>;
const fn = (name: string) => `fixtures/oracle.timers.machines.fixture:${name}`;
const listFailing = makeFunctionReference<"query", Record<string, never>, (Omit<FailureView, "row"> & { subject: string })[]>(fn("listFailingTimers"));
const retryFailing = makeFunctionReference<"mutation", Filter, number>(fn("retryFailingTimers"));
const wakeLoop = makeFunctionReference<"mutation", Record<string, never>, null>(fn("wakeTimerLoop"));
type BatchItem = { machine: string; id: string; state: string; event: string; dueAt: number; failed?: true };
const deliverDue = makeFunctionReference<"mutation", { items: BatchItem[]; stale: never[] }, null>(fn("deliverDueTimers"));
type HistoryRow = { subject: string; by: string; event: string; from: string; to: string; _creationTime: number };
type Component = { runInComponent<R>(path: string, fn: (ctx: { db: { query(table: "history"): { collect(): Promise<HistoryRow[]> } } }) => Promise<R>): Promise<R> };
const machineOf = (name: MachineName) => (name === "job" ? job : alarm) as unknown as {
  create(ctx: object, fields: object, event: object): Promise<{ id: string }>;
  trySend(ctx: object, id: string, event: object): Promise<Record<string, unknown>>;
  purge(ctx: object, id: string, options: { force: boolean }): Promise<void>;
};
const tableOf = (name: MachineName) => (name === "job" ? "jobs" : "alarms");

// The load-time check's own state: two timers whose fields and `after` the history picks.
const pairs = defineSchema({ pairs: defineTable({ state: v.union(v.object({ kind: v.literal("pair"), aBy: v.number(), bBy: v.number() }), v.object({ kind: v.literal("done") })) }) });
function define(pair: Pair) {
  const spec = (at: string, after: boolean) => (after ? { at, after: 1_000 } : { at });
  const rules = {
    name: "pair",
    table: "pairs",
    callers: { user: "Not yours." },
    events: { user: { GO: {} } },
    states: { start: { on: { GO: { to: "pair", effect: "enter" } } }, pair: { timers: { A: spec(pair.a, pair.aAfter), B: spec(pair.b, pair.bAfter) }, on: { A: { to: "done" }, B: { to: "done" } } }, done: {} },
  };
  try {
    defineMachine(pairs, rules as never, { callers: { user: () => true }, effects: { enter: async () => ({ kind: "pair", aBy: Date.now(), bBy: Date.now() }) } } as never);
    return { loaded: true };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
}

async function readWorld(t: Test, ids: Map<string, { id: string; machine: MachineName }>, settled: boolean): Promise<World> {
  const docs = await t.run(async (ctx) => [...(await ctx.db.query("jobs").collect()), ...(await ctx.db.query("alarms").collect())]);
  const names = new Map([...ids].map(([name, { id }]) => [id, name]));
  const rows: World["rows"] = Object.fromEntries([...ids.keys()].map((name) => [name, null]));
  for (const doc of docs) rows[doc.name] = { ...doc.state } as RowState;
  const failures = (await t.query(listFailing, {}))
    .map(({ subject, machine, state, event, dueAt, error, attempts, retryAt }) => ({ machine, row: names.get(subject) ?? subject, state, event, dueAt, error, attempts, retryAt }))
    .sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  const history = await (t as unknown as Component).runInComponent("stateMachines", async (ctx) => await ctx.db.query("history").collect());
  const facts: World["facts"] = {};
  for (const item of history.filter((each) => each.by === "timer"))
    (facts[names.get(item.subject) ?? item.subject] ??= []).push({ event: item.event, from: item.from, to: item.to, at: Math.floor(item._creationTime) });
  const world: World = { rows, failures, facts };
  if (settled) world.loop = (await listWorkerJobs(t)).filter((each) => each.name === "loop:loop").map((each) => each.at);
  return world;
}

async function act(t: Test, step: Step, ids: Map<string, { id: string; machine: MachineName }>) {
  const target = "row" in step ? ids.get(step.row)! : undefined;
  if (step.op === "send") {
    const event = step.event === "SET" ? { type: "SET", dueBy: step.dueBy } : { type: step.event };
    const { status, from, to, code } = await t.run(async (ctx) => await machineOf(target!.machine).trySend(ctx, target!.id, event));
    return status === "done" ? { status, from, to } : { status, code };
  }
  const table = target && tableOf(target.machine);
  if (step.op === "mode") await t.run(async (ctx) => await ctx.db.patch(table!, target!.id as never, { mode: step.mode }));
  if (step.op === "raw") await t.run(async (ctx) => await ctx.db.patch(table!, target!.id as never, { state: step.to === "idle" ? { kind: "idle" } : { kind: "waiting", dueBy: step.dueBy } }));
  if (step.op === "purge") await t.run(async (ctx) => await machineOf(target!.machine).purge(await getInternalCtx(timedMachines, ctx), target!.id, { force: true }));
  if (step.op === "wake" || step.op === "once") await t.mutation(wakeLoop, {});
  if (step.op === "retry") return { retried: await t.mutation(retryFailing, step.filter) };
  if (step.op === "stale") {
    // The loop's query flags an item whose row and timer has a record; the batch reaches the worker mutation after the row changed.
    const flagged = (await t.query(listFailing, {})).some((item) => item.machine === target!.machine && item.subject === target!.id && item.state === step.state && item.event === step.event);
    const item: BatchItem = { machine: target!.machine, id: target!.id, state: step.state, event: step.event, dueAt: step.dueAt, ...(flagged ? { failed: true as const } : {}) };
    await t.mutation(deliverDue, { items: [item], stale: [] });
  }
  return null;
}

// The clock moved on by `ms`, running every scheduled function due on the way at its time, as the test helpers'
// `advanceTime` does, but bounded: a loop that runs over 100 times at one instant, or 5,000 times in one step, never
// sleeps as it owes. No legal history comes near either (at most 4 at one instant, and 286 over 7 days, seen at 5 times
// the runs). It returns what went wrong, for the check, rather than spin for an hour.
const SPIN_LIMIT = 100;
const STEP_LIMIT = 5_000;
const MAX_DELAY_MS = 2 ** 31 - 1;
async function settle(t: Test, ms: number): Promise<string | null> {
  const until = Date.now() + ms;
  let [now, atOnce] = [Date.now(), 0];
  for (let runs = 1; ; runs++) {
    await t.finishInProgressScheduledFunctions();
    let reached = false;
    const end = setTimeout(() => (reached = true), Math.min(Math.max(0, until - Date.now()), MAX_DELAY_MS));
    const waiting = vi.getTimerCount();
    vi.advanceTimersToNextTimer();
    const fired = waiting - vi.getTimerCount();
    clearTimeout(end);
    if (reached && fired === 1 && Date.now() >= until) return null;
    atOnce = Date.now() === now ? atOnce + 1 : 0;
    now = Date.now();
    if (atOnce > SPIN_LIMIT) return `the loop ran over ${SPIN_LIMIT} times at ${now} without sleeping`;
    if (runs > STEP_LIMIT) return `the loop ran over ${STEP_LIMIT} times in one step without sleeping as it owes`;
  }
}

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void) {
  observe("definition", define(plan.pair));
  vi.useFakeTimers({ now: BASE });
  try {
    const t = convexTest(schema, modules);
    register(t);
    const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
    let ids: Map<string, { id: string; machine: MachineName }>;
    try {
      const made = await t.run(async (ctx) => {
        const made: [string, { id: string; machine: MachineName }][] = [];
        for (const row of plan.rows) {
          const fields = { name: row.name, mode: row.mode };
          const kind = row.born.replace("raw ", "");
          const state = kind === "waiting" ? { kind, dueBy: row.due } : { kind };
          const id = row.born.startsWith("raw ")
            ? ((await ctx.db.insert(tableOf(row.machine), { ...fields, state } as never)) as string)
            : (await machineOf(row.machine).create(ctx, fields, kind === "idle" ? { type: "MAKE" } : kind === "ticking" ? { type: "OPEN" } : { type: "PLAN", dueBy: row.due })).id;
          made.push([row.name, { id, machine: row.machine }]);
        }
        return made;
      });
      ids = new Map(made);
      const spun = await settle(t, 0);
      observe("setup", { ...(await readWorld(t, ids, true)), ...(spun ? { spun } : {}) });
      if (spun) return;
    } catch (error) {
      observe("setup", { threw: message(error) });
      return;
    }
    for (const [index, step] of plan.steps.entries()) {
      if (Date.now() !== step.now) throw new Error(`driver: the clock is at ${Date.now()}, and the plan at ${step.now}`);
      let result: unknown;
      try {
        result = await act(t, step, ids);
      } catch (error) {
        result = { threw: message(error) };
      }
      observe(`result ${index}`, result);
      try {
        let spun: string | null = null;
        if (step.op === "once") await runLoopOnce(t);
        else spun = await settle(t, step.op === "advance" ? step.ms : 0);
        observe(`step ${index}`, { ...(await readWorld(t, ids, step.op !== "once")), ...(spun ? { spun } : {}) });
        if (spun) return;
      } catch (error) {
        observe(`step ${index}`, { threw: message(error) });
        return;
      }
    }
  } finally {
    vi.useRealTimers();
  }
}

// ------------------------------------------------------------------ The check
//
// Each law compares its part of the world at every checkpoint: delivery
// timing the rows and the timer facts (a fact's time is when it was
// delivered); deadlines the library owns each ticking row's two fields, and
// the load-time check; a failing delivery the records, and the rows that
// hold one; order and isolation, after a single run or while anything fails,
// every row without a record; sleeping and waking the loop's next run once
// settled, the records' keys, and what retryFailingTimers returned.

const LAW = {
  timing: "a timer fires at or after its deadline, never before, and once",
  owned: "the library sets the deadlines it owns, and one field is one timer's",
  failing: "a failing delivery leaves the row and counts per row and timer",
  order: "the most overdue go first, and a failing timer never delays another",
  sleeping: "the loop sleeps until the earliest deadline or retry, or until told",
} as const;
type Law = keyof typeof LAW;
type Loose = Record<string, unknown>;

const pick = <T extends Loose>(record: T | undefined, names: string[]) => Object.fromEntries(Object.entries(record ?? {}).filter(([name]) => names.includes(name)));
const ticking = (world: World) => Object.fromEntries(Object.entries(world.rows ?? {}).map(([name, state]) => [name, state?.kind === "ticking" ? state : null]));
// A record's error as the law reads it: a throwing effect's own message, or any other text for a step that left its deadline past.
const readError = (failures: FailureView[] | undefined) => (failures ?? []).map((item) => ({ ...item, error: item.error === BROKEN ? BROKEN : typeof item.error === "string" && item.error ? STILL_DUE : item.error }));

function check(law: Law) {
  const name = LAW[law];
  return (_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const at = (checkpoint: string) => trace.find((item) => item.checkpoint === checkpoint)?.value;
    if (law === "owned") {
      const observed = at("definition") as { loaded?: true; refused?: string } | undefined;
      const owed = expected.definition;
      if ("loaded" in owed && !observed?.loaded) return violation("definition", `defineMachine refused two timers on two fields: ${observed?.refused}`, name, { actual: observed, expected: owed });
      if ("refused" in owed) {
        const text = observed?.refused;
        if (typeof text !== "string") return violation("definition", `defineMachine loaded two timers at "${owed.refused.field}"`, name, { actual: observed, expected: owed });
        if (!owed.refused.timers.every((timer) => new RegExp(`\\b${timer}\\b`).test(text)) || !text.includes(`"${owed.refused.field}"`))
          return violation("definition", "the refusal doesn't name both timers and their field", name, { actual: observed, expected: owed });
      }
    }
    for (const owed of expected.checkpoints) {
      const world = at(owed.name) as World | undefined;
      if (!world) break;
      const where = owed.name;
      // A loop that never sleeps, or production throwing at a legal step, breaks every law the history is checking:
      // nothing after it is what the law owes. No step here throws in a working library: trySend returns its refusals.
      if (world.spun) return violation(where, world.spun, name, { actual: world.spun, expected: "the loop sleeps once nothing is due" });
      if (world.threw !== undefined) return violation(where, `production threw: ${world.threw}`, name, { actual: world.threw, expected: owed.world });
      const result = where === "setup" ? undefined : (at(`result ${where.slice(5)}`) as { threw?: string } | null | undefined);
      if (result?.threw !== undefined) return violation(`result ${where.slice(5)}`, `production threw: ${result.threw}`, name, { actual: result, expected: owed.result });
      let found: Verdict | undefined;
      if (law === "timing") found = differs(where, name, { rows: world.rows, facts: world.facts }, { rows: owed.world.rows, facts: owed.world.facts }, "rows and timer facts aren't what their deadlines owe");
      if (law === "owned") found = differs(where, name, ticking(world), ticking(owed.world), "a ticking row's deadlines aren't now + after from when it entered, or from its own timer's delivery");
      if (law === "failing")
        found =
          differs(where, name, readError(world.failures), owed.world.failures, "the failure records aren't one per failing row and timer, with its count and next try") ??
          differs(where, name, { rows: pick(world.rows, owed.failing), facts: pick(world.facts, owed.failing) }, { rows: pick(owed.world.rows, owed.failing), facts: pick(owed.world.facts, owed.failing) }, "a failing delivery changed its row or history");
      if (law === "order" && (owed.kind === "once" || owed.failing.length)) {
        const others = Object.keys(owed.world.rows).filter((row) => !owed.failing.includes(row));
        found = differs(where, name, { rows: pick(world.rows, others), facts: pick(world.facts, others) }, { rows: pick(owed.world.rows, others), facts: pick(owed.world.facts, others) }, "a row on another timer wasn't delivered as its deadline owes");
      }
      if (law === "sleeping") {
        const keys = (failures: FailureView[] | undefined) => (failures ?? []).map(keyOf);
        found = differs(where, name, keys(world.failures), keys(owed.world.failures), "the records cleared aren't those retried, or those whose row moved on");
        if (!found && owed.result !== null && where !== "setup") found = differs(`result ${where.slice(5)}`, name, pick(at(`result ${where.slice(5)}`) as Loose, ["retried"]), pick(owed.result as Loose, ["retried"]), "retryFailingTimers didn't return how many it cleared");
        if (!found && owed.kind === "settled") found = differs(where, name, world.loop, owed.world.loop, "the loop's next run isn't the earliest deadline or retry, at most 7 days on, or none");
      }
      if (found) return found;
    }
    return pass;
  };
}

// ------------------------------------------------------------------ Reach
//
// Every state a law needs has a constructed history that enters it: each
// kind of deadline number, the boundary 1 ms before a deadline, the 7-day
// sleep, 25 and 26 due together, 49 and 50 rows failing on one timer, the
// count rising for one deadline or restarting for another, and each shape of retry filter. The
// model names the states a history entered, from the plan alone.

const REACH = [
  "a deadline below zero delivered",
  "a deadline of -0 delivered",
  "a deadline of 0 delivered",
  "an overdue deadline delivered when a step told the loop",
  "a deadline delivered at its time, not 1 ms before",
  "a deadline beyond the 7-day sleep delivered on time",
  "a raw-written deadline delivered after wakeTimerLoop",
  "a raw-written deadline the loop found on its own",
  "a stale item for a deadline the row no longer holds skipped",
  "a stale item not yet due skipped",
  "a stale item for a state the row left skipped",
  "a stale item for a purged row skipped",
  "a failing stale item skipped: its record cleared",
  "a stale batch's item still held and due, delivered",
  "a row left its state before its deadline",
  "a deadline moved before it was due",
  "born into a timed state",
  "born ticking",
  "entered ticking by a step",
  "TICK re-armed its own field and kept DUE's",
  "POKE kept both deadlines",
  "DUE left ticking",
  "two timers at one field refused",
  "two timers at one field, neither with after",
  "two timers at two fields loaded",
  "a delivery threw",
  "a delivery left its deadline past",
  "a failure beside a delivery in one run",
  "a try after the fifth waits 6 hours",
  "healed at its next try",
  "a failing row's new deadline delivered in a single run, its record cleared by it",
  "a new deadline already due starts at one",
  "a record cleared as its new deadline is ahead",
  "a record cleared as the row left its state",
  "a purged row's record cleared",
  "a record cleared by retryFailingTimers",
  "25 due in one run",
  "26 due: the 25 most overdue in one run",
  "49 failing on one timer, not paused",
  "50 failing: the timer paused",
  "a healthy row waited on a paused timer",
  "a healthy deadline ahead on a paused timer left out of the sleep",
  "the same event in another state fired while one was paused",
  "another machine's timer fired while one was paused",
  "a paused timer resumed",
  "fully asleep: nothing scheduled",
  "asleep until a retry",
  "slept 7 days, then again",
  "woken from full sleep",
  "a ping kept a run due within a second",
  "retried with {  }",
  "retried with { machine }",
  "retried with { machine, state }",
  "retried with { machine, state, event }",
  "retried with { state }",
  "retried with { event }",
  "retried with { state, event }",
  "retried with { machine, event }",
] as const;
type State = (typeof REACH)[number];

const NO_ACT: Act = { op: "advance", row: 0, event: "POKE", due: "now", ms: 0, mode: "ok", to: "idle", retryMachine: "-", retryState: "-", retryEvent: "-", staleState: "waiting", staleEvent: "DUE" };
const send = (row: number, event: UserEvent, due: DueTag = "now"): Act => ({ ...NO_ACT, op: "send", row, event, due });
const advance = (ms: Act["ms"]): Act => ({ ...NO_ACT, op: "advance", ms });
const setMode = (row: number, mode: Mode): Act => ({ ...NO_ACT, op: "mode", row, mode });
const rawWrite = (row: number, to: "idle" | "waiting", due: DueTag = "now"): Act => ({ ...NO_ACT, op: "raw", row, to, due });
const wake: Act = { ...NO_ACT, op: "wake" };
const once: Act = { ...NO_ACT, op: "once" };
const purge = (row: number): Act => ({ ...NO_ACT, op: "purge", row });
const staleItem = (row: number, staleState: Kind, staleEvent: Act["staleEvent"], due: DueTag): Act => ({ ...NO_ACT, op: "stale", row, staleState, staleEvent, due });
const retry = (retryMachine: Act["retryMachine"] = "-", retryState: Act["retryState"] = "-", retryEvent: Act["retryEvent"] = "-"): Act => ({ ...NO_ACT, op: "retry", retryMachine, retryState, retryEvent });
const row = (machine: MachineName, born: Born, due: DueTag = "now", mode: Mode = "ok", jitter = 0): RowSpec => ({ machine, born, due, mode, jitter });
const times = <T,>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));

const SHARED: Pair = { a: "aBy", b: "aBy", aAfter: true, bAfter: true };
const TWO_FIELDS: Pair = { a: "aBy", b: "bBy", aAfter: true, bAfter: false };
type Scenario = { name: string; enters: State[]; rows: RowSpec[]; acts: Act[]; pair?: Pair; tail?: boolean };
const scenario = ({ name, enters, rows, acts, pair, tail = true }: Scenario) => ({
  name,
  enters,
  build: (base: History): History => ({ pair: pair ?? TWO_FIELDS, rows, acts: [...acts, ...(tail ? base.acts : [])].slice(0, 40) }),
});

const SCENARIOS = {
  belowZero: scenario({
    name: "deadlines below zero, -0 and 0, by a step, at birth and raw",
    enters: ["a deadline below zero delivered", "a deadline of -0 delivered", "a deadline of 0 delivered", "a raw-written deadline delivered after wakeTimerLoop", "born into a timed state"],
    pair: TWO_FIELDS,
    rows: [row("job", "waiting", "negative"), row("alarm", "idle"), row("job", "idle"), row("alarm", "raw idle")],
    acts: [send(1, "SET", "negativeZero"), send(2, "SET", "zero"), rawWrite(3, "waiting", "negative"), wake, advance(1_000)],
  }),
  overdue: scenario({
    name: "deadlines already past or at now fire as the step tells the loop",
    enters: ["an overdue deadline delivered when a step told the loop"],
    rows: [row("job", "idle"), row("alarm", "idle"), row("job", "idle")],
    acts: [send(0, "SET", "past"), send(1, "SET", "justPast"), send(2, "SET", "now")],
  }),
  boundary: scenario({
    name: "nothing 1 ms before a deadline, and the delivery at it",
    enters: ["a deadline delivered at its time, not 1 ms before"],
    rows: [row("job", "waiting", "second"), row("alarm", "idle")],
    acts: [advance(999), advance(1), advance(MINUTE)],
  }),
  moved: scenario({
    name: "a row that leaves, and a deadline that moves, before they fall due",
    enters: ["a row left its state before its deadline", "a deadline moved before it was due"],
    rows: [row("job", "waiting", "minute"), row("job", "waiting", "minute"), row("alarm", "ticking")],
    acts: [send(0, "STOP"), send(1, "SET", "hour"), send(2, "SET", "minute"), advance(MINUTE), advance(60 * MINUTE)],
  }),
  far: scenario({
    name: "a deadline 8 days ahead: the loop sleeps 7, then the rest",
    enters: ["a deadline beyond the 7-day sleep delivered on time", "slept 7 days, then again"],
    rows: [row("alarm", "waiting", "far")],
    acts: [advance(7 * DAY), advance(7 * DAY)],
  }),
  rawFound: scenario({
    name: "a raw-written deadline the loop finds as it wakes for another",
    enters: ["a raw-written deadline the loop found on its own"],
    rows: [row("job", "idle"), row("alarm", "waiting", "minute")],
    acts: [rawWrite(0, "waiting", "second"), advance(MINUTE)],
  }),
  ticking: scenario({
    name: "ticking: born, TICK twice, POKE between, DUE leaves, START again",
    enters: ["born ticking", "TICK re-armed its own field and kept DUE's", "POKE kept both deadlines", "DUE left ticking", "entered ticking by a step"],
    rows: [row("job", "ticking"), row("alarm", "idle")],
    acts: [advance(MINUTE), send(0, "POKE"), advance(MINUTE), advance(MINUTE), send(0, "START"), send(1, "START"), advance(MINUTE)],
  }),
  shared: scenario({ name: "two timers at one field, each with after", enters: ["two timers at one field refused"], pair: SHARED, rows: [row("job", "idle")], acts: [advance(0)] }),
  sharedBare: scenario({
    name: "two timers at one field, neither with after",
    enters: ["two timers at one field refused", "two timers at one field, neither with after"],
    pair: { a: "bBy", b: "bBy", aAfter: false, bAfter: false },
    rows: [row("job", "idle")],
    acts: [advance(0)],
  }),
  twoFields: scenario({ name: "two timers at two fields", enters: ["two timers at two fields loaded"], pair: TWO_FIELDS, rows: [row("job", "idle")], acts: [advance(0)] }),
  failBatch: scenario({
    name: "a throwing step, a step that stays due, and a good row in one run",
    enters: ["a delivery threw", "a delivery left its deadline past", "a failure beside a delivery in one run"],
    rows: [row("job", "waiting", "second", "broken"), row("job", "waiting", "second", "stuck"), row("alarm", "waiting", "second"), row("job", "ticking", "now", "broken")],
    acts: [advance(1_000), advance(MINUTE), advance(5 * MINUTE)],
  }),
  backoff: scenario({
    name: "a broken row tried after 1, 5, 25, 125 and 360 minutes, then fixed",
    enters: ["a delivery threw", "a try after the fifth waits 6 hours", "healed at its next try"],
    rows: [row("alarm", "waiting", "second", "broken")],
    acts: [advance(1_000), advance(MINUTE), advance(5 * MINUTE), advance(60 * MINUTE), advance(6 * 60 * MINUTE), advance(6 * 60 * MINUTE), setMode(0, "ok"), advance(6 * 60 * MINUTE)],
  }),
  reset: scenario({
    name: "after two failures a new deadline starts at one and retries a minute later",
    enters: ["a new deadline already due starts at one"],
    rows: [row("job", "waiting", "second", "broken")],
    acts: [advance(1_000), advance(MINUTE), send(0, "SET", "now"), advance(59_999), advance(1)],
  }),
  resetAfterLongWait: scenario({
    name: "after four failures the next deadline waits one minute instead of six hours",
    enters: ["a new deadline already due starts at one"],
    rows: [row("alarm", "waiting", "second", "broken")],
    acts: [advance(1_000), advance(MINUTE), advance(5 * MINUTE), advance(60 * MINUTE), send(0, "SET", "justPast"), setMode(0, "ok"), advance(59_999), advance(1)],
  }),
  healedOnce: scenario({
    name: "a failing row, fixed, given a past deadline raw: one run delivers it and clears its record",
    enters: ["a failing row's new deadline delivered in a single run, its record cleared by it", "a new deadline already due starts at one"],
    rows: [row("job", "waiting", "second", "broken"), row("job", "waiting", "second", "broken")],
    // In the same run r0 heals and r1 fails for the first time at its new deadline.
    acts: [advance(1_000), setMode(0, "ok"), rawWrite(0, "waiting", "past"), rawWrite(1, "waiting", "justPast"), once],
  }),
  clear: scenario({
    name: "records cleared: a new deadline ahead, a row that left, a purged row",
    enters: ["a record cleared as its new deadline is ahead", "a record cleared as the row left its state", "a purged row's record cleared"],
    rows: [row("job", "waiting", "second", "broken"), row("job", "waiting", "second", "broken"), row("alarm", "waiting", "second", "broken"), row("alarm", "waiting", "hour")],
    acts: [advance(1_000), send(0, "SET", "minute"), send(1, "STOP"), purge(2), advance(MINUTE), advance(60 * MINUTE)],
  }),
  retries: scenario({
    name: "retryFailingTimers with every shape of filter",
    enters: [
      "a record cleared by retryFailingTimers",
      "asleep until a retry",
      "retried with { machine, state, event }",
      "retried with { machine, state }",
      "retried with { machine }",
      "retried with { state }",
      "retried with { event }",
      "retried with { state, event }",
      "retried with {  }",
    ],
    tail: false,
    rows: [row("job", "waiting", "second", "broken"), row("alarm", "waiting", "second", "broken"), row("job", "ticking", "now", "broken"), row("alarm", "ticking", "now", "broken")],
    acts: [
      advance(MINUTE),
      retry("job", "waiting", "DUE"),
      retry("alarm", "ticking"),
      retry("job"),
      retry("-", "waiting"),
      retry("-", "-", "TICK"),
      retry("-", "ticking", "DUE"),
      retry(),
      retry("alarm", "-", "DUE"),
      advance(MINUTE),
    ],
  }),
  asleep: scenario({
    name: "nothing owed: the loop is fully asleep until a step sets a deadline",
    enters: ["fully asleep: nothing scheduled", "woken from full sleep"],
    rows: [row("job", "waiting", "second")],
    acts: [advance(1_000), advance(60 * MINUTE), send(0, "SET", "minute"), advance(MINUTE)],
  }),
  burst25: scenario({
    name: "25 raw deadlines due together: one run delivers them all",
    enters: ["25 due in one run", "a raw-written deadline delivered after wakeTimerLoop"],
    tail: false,
    rows: times(25, (index) => row(index % 2 ? "alarm" : "job", "raw waiting", "past", "ok", index)),
    acts: [once, advance(0)],
  }),
  burst26: scenario({
    name: "26 raw deadlines due together: one run delivers the 25 most overdue",
    enters: ["26 due: the 25 most overdue in one run"],
    tail: false,
    rows: times(26, (index) => row(index % 2 ? "alarm" : "job", "raw waiting", "past", "ok", index)),
    acts: [once, advance(0)],
  }),
  stale: scenario({
    name: "a stale batch: an old deadline, one not yet due, a state the row left, a purged row, the wrong state",
    enters: [
      "a stale item for a deadline the row no longer holds skipped",
      "a stale item not yet due skipped",
      "a stale item for a state the row left skipped",
      "a stale item for a purged row skipped",
      "a failing stale item skipped: its record cleared",
    ],
    rows: [row("job", "waiting", "zero"), row("alarm", "waiting", "hour"), row("job", "idle"), row("alarm", "waiting", "hour"), row("job", "waiting", "negative", "broken"), row("alarm", "waiting", "hour"), row("job", "waiting", "negative", "broken")],
    acts: [
      // r4 failed at -1000, then is written idle with no step, so its record stands: the flagged item clears it.
      rawWrite(4, "idle"),
      staleItem(4, "waiting", "DUE", "negative"),
      // r2's past deadline, written raw, moved by a step to a minute on: the old one is still in the batch.
      rawWrite(2, "waiting", "past"),
      send(2, "SET", "minute"),
      staleItem(2, "waiting", "DUE", "past"),
      // r0 delivered its 0 and left; r1 holds its hour, not yet due, and has no TICK, nor a ticking DUE; r3 is purged.
      staleItem(0, "waiting", "DUE", "zero"),
      staleItem(1, "waiting", "DUE", "hour"),
      staleItem(1, "ticking", "DUE", "hour"),
      staleItem(1, "waiting", "TICK", "hour"),
      purge(3),
      staleItem(3, "waiting", "DUE", "past"),
      // r6 failed at -1000 and waits for its retry: an item naming its deadline under another state is skipped.
      staleItem(6, "ticking", "DUE", "negative"),
      advance(60 * MINUTE),
    ],
  }),
  pausedSleep: scenario({
    name: "50 rows failing on job's DUE in waiting, and a healthy one there due in an hour: the loop doesn't wake for it",
    enters: ["50 failing: the timer paused", "a healthy deadline ahead on a paused timer left out of the sleep", "fully asleep: nothing scheduled"],
    tail: false,
    rows: [...times(50, (index) => row("job", "waiting", "past", "broken", index)), row("job", "waiting", "hour")],
    acts: [advance(MINUTE), advance(60 * MINUTE)],
  }),
  failing49: scenario({
    name: "49 rows failing on job's DUE in waiting: it isn't paused",
    enters: ["49 failing on one timer, not paused"],
    tail: false,
    rows: [...times(49, (index) => row("job", "waiting", "past", "broken", index)), row("job", "waiting", "minute"), row("alarm", "waiting", "minute"), row("job", "ticking")],
    acts: [advance(MINUTE)],
  }),
  failing50: scenario({
    name: "50 rows failing on job's DUE in waiting: paused, and nothing else waits",
    enters: ["50 failing: the timer paused", "a healthy row waited on a paused timer", "the same event in another state fired while one was paused", "another machine's timer fired while one was paused", "a paused timer resumed"],
    tail: false,
    rows: [...times(50, (index) => row("job", "waiting", "past", "broken", index)), row("job", "waiting", "minute"), row("alarm", "waiting", "minute"), row("job", "ticking")],
    acts: [advance(MINUTE), advance(MINUTE), advance(MINUTE), purge(0), send(51, "SET", "hour")],
  }),
};

// ------------------------------------------------------------------ The laws

const corrupt = (checkpoint: string, change: (value: Loose) => unknown) => (trace: ReadonlyArray<Observation>) =>
  trace.map((item) => (item.checkpoint === checkpoint ? { ...item, value: change(structuredClone(item.value) as Loose) } : item));
type Common = Pick<Parameters<typeof oracleProperty<History, Expected, Plan>>[0], "resolve" | "model" | "driver" | "reached" | "timeout">;
const common: Common = { resolve, model, driver, reached: (_plan, _trace, expected) => expected.reach, timeout: 600_000 };
const histories = (needed: State[], constructed: ReturnType<typeof scenario>[], runs = 6) => {
  const states = [...new Set([...needed, ...constructed.flatMap((each) => each.enters)])];
  return { arbitrary: historyArb, states, measured: REACH.filter((state) => !states.includes(state)), runs, fixedSeeds: [20261210], bases: 1, constructed };
};

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "timers-fire-at-or-after-their-deadline-once",
  // The gap runner treats Convex registration and the nested handler as separate functions.
  owns: [
    "src/component/lib.ts#handler",
    "src/client/machine.ts#defineMachines",
    "src/client/machine.ts#wake",
    "src/client/machine.ts#pingWorker",
    "src/client/machine.ts#deadlines",
    "src/client/machine.ts#setDeadlines",
    "src/client/machine.ts#errorText",
    "src/client/machine.ts#fire",
    "src/client/machine.ts#findDueTimers",
    "src/client/machine.ts#deliverDueTimers",
    "src/component/lib.ts#timerFailed",
    "src/component/lib.ts#timerResolved",
    "src/component/lib.ts#failingTimers",
    "src/component/lib.ts#retryTimers",
    "src/component/lib.ts#pingTimers",
  ],
  law: {
    statement:
      "For every deadline a row holds in a timed state, set by a library step or written raw and followed by wakeTimerLoop, its timer never fires before the deadline, never after the row left the state or the deadline moved, at most once per deadline, and does fire at or after it once the loop has been told; a deadline already past fires at once, 0, -0 and below zero included.",
    authority:
      "README.md \"The pieces\", Timers (\"A timer fires at or after its deadline, never before, and once\"); spec/timers.qnt p1-p3, p6; decision by Mike Cann (GitHub mikecann), 2026-12-10: a deadline below zero, -0 included, fires at once like any past deadline.",
    limits:
      "A delivery's time is checked as the later of its deadline and the moment the loop was told: the fake clock lets production meet that exactly. NaN and ±Infinity aren't generated. Raw writes put a row only in idle or waiting. Two deadlines of one row falling due at once are never generated. A stale batch reaches the worker mutation one item at a time, called directly, flagged failing when its row and timer has a record.",
  },
  histories: histories([], [SCENARIOS.belowZero, SCENARIOS.overdue, SCENARIOS.boundary, SCENARIOS.moved, SCENARIOS.far, SCENARIOS.rawFound, SCENARIOS.stale]),
  check: check("timing"),
  calibrations: [
    {
      name: "a deadline delivered 1 ms early",
      law: LAW.timing,
      history: { constructed: SCENARIOS.boundary.name },
      corrupt: corrupt("step 0", (world) => ({ ...world, rows: { ...(world.rows as Loose), r0: { kind: "idle" } }, facts: { r0: [{ event: "DUE", from: "waiting", to: "idle", at: BASE + 999 }] } })),
    },
    {
      name: "a stale batch's old deadline delivered after a step moved it",
      law: LAW.timing,
      history: { constructed: SCENARIOS.stale.name },
      corrupt: corrupt("step 4", (world) => ({ ...world, rows: { ...(world.rows as Loose), r2: { kind: "idle" } }, facts: { ...(world.facts as Loose), r2: [{ event: "DUE", from: "waiting", to: "idle", at: BASE }] } })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "timers-library-owns-its-deadlines",
  owns: ["src/client/machine.ts#check", "src/client/machine.ts#effect", "src/client/machine.ts#setDeadlines", "src/client/machine.ts#deliverEvent", "src/client/machine.ts#deadlines"],
  law: {
    statement:
      "For every state with { at, after } timers, entering it sets each field to now + after; that timer's firing while the row stays re-arms only its own field, to now + after from the delivery, and leaves the other timers' fields; any other step that stays leaves them all; and defineMachine refuses a state where two timers name the same field.",
    authority: "README.md \"Define the machine\", the `{ at, after }` form; decision by Mike Cann (GitHub mikecann), 2026-12-10: each timer in a state has its own `at` field, and defineMachine refuses two on one.",
    limits: "The refusal's wording is checked only for naming both timers and the field. Only TICK, of the two timers, stays: a leaving timer's field goes with its state.",
  },
  histories: histories([], [SCENARIOS.ticking, SCENARIOS.shared, SCENARIOS.sharedBare, SCENARIOS.twoFields]),
  check: check("owned"),
  calibrations: [
    {
      name: "TICK re-armed from its old deadline plus a millisecond",
      law: LAW.owned,
      history: { constructed: SCENARIOS.ticking.name },
      corrupt: corrupt("step 0", (world) => ({ ...world, rows: { ...(world.rows as Loose), r0: { kind: "ticking", tickBy: BASE + 2 * TICK_MS + 1, endBy: BASE + END_MS } } })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "timers-failing-delivery-is-recorded-per-row-and-timer",
  owns: ["src/client/machine.ts#deliverEvent", "src/client/machine.ts#errorText", "src/component/lib.ts#timerFailed", "src/component/lib.ts#timerResolved", "src/component/lib.ts#failingTimers"],
  law: {
    statement:
      "For every delivery that throws, or leaves the row in its state with that deadline still past, the row and its history are unchanged, the rest of the batch runs, and the row and timer's record holds the error, a count from 1 that rises only for repeated failures at the same deadline and restarts at 1 when the deadline changes, and the next try after 1, 5, 25, 125, then 360 minutes; it clears when a delivery gets through, on retryFailingTimers, or when a run sees the row no longer holds that deadline.",
    authority:
      "README.md \"The pieces\", A timer whose step throws; FAQ \"What if a row ends up somewhere it shouldn't?\"; src/component/lib.ts backoff comment; src/component/schema.ts failure.dueAt (a row whose deadline moved is no longer this failure).",
    limits: "A still-due failure's error is checked only as some text other than a throwing effect's message.",
  },
  histories: histories([], [SCENARIOS.failBatch, SCENARIOS.backoff, SCENARIOS.reset, SCENARIOS.resetAfterLongWait, SCENARIOS.clear, SCENARIOS.stale, SCENARIOS.healedOnce]),
  check: check("failing"),
  calibrations: [
    {
      name: "the old deadline's two attempts carried over",
      law: LAW.failing,
      history: { constructed: SCENARIOS.reset.name },
      corrupt: corrupt("step 2", (world) => ({ ...world, failures: (world.failures as FailureView[]).map((item) => ({ ...item, attempts: 3, retryAt: BASE + 61_000 + 25 * MINUTE })) })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "timers-most-overdue-first-and-failures-isolated",
  owns: ["src/client/machine.ts#findDueTimers", "src/client/machine.ts#deliverDueTimers", "src/client/machine.ts#fire"],
  law: {
    statement:
      "For every run of the loop, the most overdue deadlines go first, up to 25 a run, and every due row is delivered in the end; failures on one timer in one state, up to and including 50 rows failing, when the loop stops scanning it until retryFailingTimers or until enough records clear and the loop next wakes, never delay or pause any other machine, state or event.",
    authority: "README.md \"The pieces\", Timers and A timer whose step throws; spec/timers.qnt p7; decision by Mike Cann (GitHub mikecann), 2026-12-10: a paused timer resumes when enough of its records clear and the loop next wakes.",
    limits: "Ties at the 25th place aren't generated: the bursts give each row its own deadline. Up to 60 rows.",
  },
  histories: histories([], [SCENARIOS.burst25, SCENARIOS.burst26, SCENARIOS.failing49, SCENARIOS.failing50], 4),
  check: check("order"),
  calibrations: [
    {
      name: "the least overdue of 26 delivered in the first run",
      law: LAW.order,
      history: { constructed: SCENARIOS.burst26.name },
      corrupt: corrupt("step 0", (world) => ({ ...world, rows: { ...(world.rows as Loose), r0: { kind: "idle" } } })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "timers-loop-sleeps-until-owed",
  owns: ["src/client/machine.ts#findDueTimers", "src/client/machine.ts#retryFailingTimers", "src/client/machine.ts#wakeTimerLoop", "src/client/machine.ts#listFailingTimers", "src/component/lib.ts#retryTimers"],
  law: {
    statement:
      "For every settled moment, with no deadline and no retry pending nothing is scheduled until a step sets a deadline or wakeTimerLoop is called; otherwise the loop's next run is the earliest deadline or retry, at most 7 days on; retryFailingTimers clears exactly the records matching every filter given, returns how many, and wakes the loop; and records whose row moved on or was purged clear on the next run.",
    authority: "README.md \"The pieces\", Timers (\"at most 7 days at a time ... nothing is scheduled at all\"); machine.ts findDueTimers doc; spec/timers.qnt p4-p5.",
    limits: "The worker's monitor job isn't checked. Only the loop's scheduled time is compared, not how the Batch Worker gets there; a loop that runs over 100 times at one instant, or 5,000 in a step, is taken as never sleeping.",
  },
  histories: histories([], [SCENARIOS.asleep, SCENARIOS.retries, SCENARIOS.far, SCENARIOS.pausedSleep]),
  check: check("sleeping"),
  calibrations: [
    {
      name: "the loop asleep beyond 7 days",
      law: LAW.sleeping,
      history: { constructed: SCENARIOS.far.name },
      corrupt: corrupt("setup", (world) => ({ ...world, loop: [BASE + 8 * DAY] })),
    },
    {
      name: "the loop running on at one instant, never sleeping",
      law: LAW.sleeping,
      history: { constructed: SCENARIOS.far.name },
      corrupt: corrupt("step 0", (world) => ({ ...world, spun: `the loop ran over ${SPIN_LIMIT} times at ${BASE} without sleeping` })),
    },
    {
      name: "the loop waking for a healthy deadline on a paused timer",
      law: LAW.sleeping,
      history: { constructed: SCENARIOS.pausedSleep.name },
      corrupt: corrupt("step 0", (world) => ({ ...world, loop: [BASE + 60 * MINUTE] })),
    },
  ],
});
