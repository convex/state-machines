/// <reference types="vite/client" />
/**
 * This oracle owns what survives a write or prune and what a reader gets
 * back across pages. It checks record, list and prune in component/lib.ts
 * through listHistory and pruneHistory in client/machine.ts.
 *
 * ```ts
 * await cell.listHistory(ctx, id, { paginationOpts }) // → oldest first, only this cell
 * await tag.listHistory(ctx, id, { paginationOpts, order: "desc" }) // → newest tag fact first, even on the same row
 * await machines.pruneHistory(ctx, { before: 1000 }) // → keeps facts written at 1000
 *                                                    // → { deleted: 500, more: true } with 501 older facts
 * await machines.pruneHistory(ctx, { before: NaN }) // → throws and keeps everything
 * ```
 *
 * The 501st oldest fact can be the first fact of a different machine.
 * A prune has one global budget, though each read sees only one machine
 * and subject. For every series of writes, paging a subject in either
 * direction returns each of its facts once in insertion order or its
 * reverse (README History and component/lib.test.ts). For every prune,
 * at most the oldest 500 facts strictly before the cutoff disappear.
 * A full batch asks for another call. An invalid date must leave every
 * stream intact (pruneHistory's contract and the NaN regression).
 *
 * The model keeps one array in write order. The driver records batches
 * through the component, runs the catalog's prune and follows cursors
 * through both machines on both subjects after each operation. Page
 * boundaries and cursors are the reader's choice. We check the whole
 * stream, the page size bound and progress. Within a batch convex-test
 * adds fractional milliseconds, so we check the millisecond and order.
 *
 * A read completes before the next write. Live endCursor refreshes have
 * their own component test. The sends oracle covers creation of the
 * facts by a step. Here writes are component inputs, including purges
 * and ignored links. There are no concurrent writers.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { convexTest } from "convex-test";
import type { GenericId } from "convex/values";
import fc from "fast-check";
import { vi } from "vitest";
import { register, runAsInternal } from "../test.js";
import { cell, oracleMachines, tag } from "./fixtures/oracle.machines.fixture.js";
import schema from "./fixtures/oracle.schema.fixture.js";
import type { HistoryEntry } from "./machine.js";

const modules = import.meta.glob(["./_generated/*.ts", "./fixtures/oracle.*.fixture.ts"]);
const streams = [
  { machine: "cell", subject: "a" }, { machine: "tag", subject: "a" },
  { machine: "cell", subject: "b" }, { machine: "tag", subject: "b" },
] as const;
type Fact = typeof streams[number] & Omit<HistoryEntry, "at">;
const baseAt = 1_700_000_000_000;
type Write = { op: "write"; count: number; stream: number; kind: "step" | "ignored" | "purged"; spread: boolean };
type Prune = { op: "prune"; cutoff: "first" | "last" | "now" | "bad" | "never" | "all" };
type History = { order: "asc" | "desc" | "default"; pageSize: number; actions: (Write | Prune)[] };
type Plan = Pick<History, "order" | "pageSize"> & { steps: { at: number; facts: Fact[]; before?: number }[] };

// The first record of a batch lands on a whole millisecond. Even a full
// batch of 501 fits before the next millisecond in convex-test.
function resolveHistory({ order, pageSize, actions }: History): Plan {
  let lastAt = baseAt;
  const steps = actions.map((action, index) => {
    const at = baseAt + index * 1_000;
    if (action.op === "prune") {
      const times = { first: baseAt, last: lastAt, now: at, bad: NaN, never: -Infinity, all: Infinity };
      return { at, before: times[action.cutoff], facts: [] };
    }
    lastAt = at;
    const facts = Array.from({ length: action.count }, (_, i): Fact => ({
      ...streams[(action.stream + (action.spread ? i : 0)) % streams.length],
      kind: action.kind,
      event: action.kind === "purged" ? "" : `E${index}_${i}`,
      from: i === 0 ? "start" : "open",
      to: action.kind === "purged" ? "" : "held",
      by: i % 2 ? "timer" : "server",
      reasons: action.kind === "step" ? [] : [`reason ${index}_${i}`],
    }));
    return { at, facts };
  });
  // Keep small pages for cursor boundaries and large pages for batch
  // boundaries. A 501-row read one fact at a time buries the test in I/O.
  const large = steps.some(step => step.facts.length >= 499);
  return { order, pageSize: large ? 128 : pageSize, steps };
}

type Result = { deleted: number; more: boolean } | "invalid date" | null;
type Snapshot = { result: Result; rows: HistoryEntry[][] };
function predictHistory({ steps, order }: Plan): Snapshot[] {
  const log: (Fact & { at: number })[] = [];
  return steps.map(({ facts, at, before }) => {
    let result: Result = null;
    if (before === undefined) log.push(...facts.map(fact => ({ ...fact, at })));
    else if (Number.isNaN(before)) result = "invalid date";
    else {
      const deleted = Math.min(500, log.filter(fact => fact.at < before).length);
      log.splice(0, deleted);
      result = { deleted, more: deleted === 500 };
    }
    const rows = streams.map(key => {
      const entries = log.flatMap(({ machine, subject, ...entry }) => machine === key.machine && subject === key.subject ? [entry] : []);
      return order === "desc" ? entries.reverse() : entries;
    });
    return { result, rows };
  });
}

async function driveHistory({ steps, order, pageSize }: Plan, observe: (name: string, value: unknown) => void) {
  vi.useFakeTimers({ now: baseAt });
  try {
    const t = convexTest(schema, modules);
    const component = register(t);
    let written = 0;
    for (const [index, { facts, at, before }] of steps.entries()) {
      vi.setSystemTime(at);
      let result: Result;
      try {
        if (before === undefined) {
          result = await t.run(ctx => ctx.runMutation(component.lib.record, { facts }));
          written += facts.length;
        } else {
          result = await t.run(ctx => runAsInternal(oracleMachines, ctx, inner => oracleMachines.pruneHistory(inner, { before })))
            .catch((error: unknown) => {
              if (String(error).includes("before") && String(error).includes("NaN")) return "invalid date" as const;
              throw error;
            });
        }
        const rows: HistoryEntry[][] = [];
        for (const { machine, subject } of streams) {
          const entries: HistoryEntry[] = [];
          const reader = machine === "cell" ? cell : tag;
          let cursor: string | null = null;
          let previous: number | undefined;
          for (;;) {
            const page = await t.run(ctx => reader.listHistory(ctx, subject as GenericId<"cells">, {
              order: order === "default" ? undefined : order, paginationOpts: { numItems: pageSize, cursor },
            }));
            if (page.page.length > pageSize || (!page.isDone && (!page.page.length || page.continueCursor === cursor)) || entries.length + page.page.length > written)
              throw new Error("History page exceeded its limit or stopped advancing");
            for (const entry of page.page) {
              if (previous !== undefined && (order === "desc" ? entry.at > previous : entry.at < previous)) throw new Error("History timestamps out of order");
              previous = entry.at;
              entries.push({ ...entry, at: Math.floor(entry.at) });
            }
            if (page.isDone) break;
            cursor = page.continueCursor;
          }
          rows.push(entries);
        }
        observe(`step ${index}`, { result, rows });
      } catch (error) {
        observe(`step ${index}`, { error: String(error) });
        return;
      }
    }
  } finally {
    vi.useRealTimers();
  }
}

const writeArb = fc.record({
  op: fc.constant("write" as const), count: fc.oneof({ weight: 50, arbitrary: fc.integer({ min: 1, max: 8 }) }, { weight: 1, arbitrary: fc.constantFrom(499, 500, 501) }),
  stream: fc.nat(3), spread: fc.boolean(), kind: fc.constantFrom("step", "ignored", "purged"),
});
const pruneArb = fc.record({ op: fc.constant("prune" as const), cutoff: fc.constantFrom("first", "last", "now", "bad", "never", "all") });
const write = (count: number, stream = 0, spread = false): Write => ({ op: "write", count, stream, kind: "step", spread });
const prune = (cutoff: Prune["cutoff"]): Prune => ({ op: "prune", cutoff });
const scenario = (name: string, pageSize: number, order: History["order"], ...actions: History["actions"]) =>
  ({ name, enters: [name], build: (): History => ({ order, pageSize, actions }) });

const pages = scenario("multiple pages", 2, "desc", write(5), write(8, 1, true));
const shared = scenario("shared row", 1, "default", write(8, 0, true));
const cutoff = scenario("exact cutoff", 2, "asc", write(3), write(2, 1), prune("last"), write(1), prune("first"));
const invalid = scenario("bad date", 1, "asc", write(3), prune("bad"));
const full = scenario("full batch", 128, "desc", write(500, 0, true), prune("now"), prune("now"));
const leftover = scenario("second batch", 128, "default", write(499, 0, true), write(2, 1, true), prune("all"), prune("all"), write(2));

// Both calls use the same finite cutoff. Crossing the global batch boundary
// must leave the records at that cutoff intact, even on a shared subject.
const survivors = scenario("cutoff after a full batch", 128, "desc", write(501, 0, true), write(2, 1, true), prune("last"), prune("last"));

function histories(allowPrune: boolean, constructed: ReturnType<typeof scenario>[]) {
  const arbitrary: fc.Arbitrary<History> = fc.record({
    order: fc.constantFrom("default", "asc", "desc"), pageSize: fc.constantFrom(1, 2, 3, 5, 128),
    actions: fc.array(allowPrune ? fc.oneof(writeArb, pruneArb) : writeArb, { minLength: 1, maxLength: 6 }),
  });
  return { arbitrary, runs: 25, fixedSeeds: [20261214], bases: 1, constructed, states: constructed.map(h => h.name) };
}

function checkHistory(law: string) {
  return (_plan: Plan, trace: readonly Observation[], expected: Snapshot[]) => {
    for (const [index, snapshot] of expected.entries()) {
      const wrong = differs(`step ${index}`, law, trace[index]?.value, snapshot);
      if (wrong) return wrong;
    }
    return pass;
  };
}
const common = { resolve: resolveHistory, model: predictHistory, driver: driveHistory };
oracleProperty<History, Snapshot[], Plan>({
  ...common,
  id: "history-pages-preserve-every-fact",
  // The gap runner treats Convex registration and the nested handler as separate functions.
  owns: ["src/component/lib.ts#handler", "src/component/lib.ts#record", "src/component/lib.ts#list", "src/client/machine.ts#listHistory"],
  law: {
    statement: "For every write, concatenating pages returns all and only that machine and subject's facts in the requested order, oldest first by default.",
    authority: "README.md History, listHistory and src/component/lib.test.ts record and list.",
    limits: "Two machines and two subjects, with no interleaved writes during a read. Times compared to the millisecond.",
  },
  histories: histories(false, [pages, shared]),
  reached: (p, _trace, expected) => [
    ...(expected.some(s => s.rows.some(r => r.length > p.pageSize)) ? ["multiple pages"] : []),
    ...(expected.some(s => s.rows[0].length && s.rows[1].length) ? ["shared row"] : []),
  ],
  check: checkHistory("pages"),
  calibrations: [{
    name: "a page dropped a fact", law: "pages", history: { constructed: pages.name },
    corrupt: trace => trace.map((item, i) => {
      if (i) return item;
      const value = item.value as Snapshot;
      return { ...item, value: { ...value, rows: value.rows.map(row => row.slice(1)) } };
    }),
  }],
});

oracleProperty<History, Snapshot[], Plan>({
  ...common,
  id: "history-prunes-oldest-first-globally",
  owns: ["src/component/lib.ts#handler", "src/component/lib.ts#prune", "src/client/machine.ts#pruneHistory", "src/component/lib.ts#record", "src/component/lib.ts#list"],
  law: {
    statement: "For every prune, delete the oldest 500 or fewer facts strictly before the cutoff across every subject, report the count and a full batch, and reject NaN without deleting.",
    authority: "pruneHistory API in machine.ts, machine.test.ts bounded pruning and src/component/lib.test.ts NaN regression.",
    limits: "Sequential writes and prunes. Cutoffs at batch boundaries, before or after all facts, or NaN.",
  },
  histories: histories(true, [cutoff, invalid, full, leftover, survivors]),
  reached: (p, _trace, expected) => [
    ...(p.steps.some((s, i) => p.steps.slice(0, i).some(w => w.facts.length && w.at === s.before)) ? ["exact cutoff"] : []),
    ...(expected.some((s, i) => typeof s.result === "object" && s.result?.more && p.steps[i].before === p.steps[i + 1]?.before &&
      s.rows.some(rows => rows.some(row => row.at === p.steps[i].before))) ? ["cutoff after a full batch"] : []),
    ...(expected.some(s => s.result === "invalid date") ? ["bad date"] : []),
    ...expected.flatMap(s => typeof s.result === "object" && s.result?.more ? [s.rows.some(r => r.length) ? "second batch" : "full batch"] : []),
  ],
  check: checkHistory("prune"),
  calibrations: [{
    name: "prune lost the cutoff row", law: "prune", history: { constructed: cutoff.name },
    corrupt: trace => trace.map((item, i) => i === 2 ? { ...item, value: { ...(item.value as Snapshot), rows: [[], [], [], []] } } : item),
  }],
});
