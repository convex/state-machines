/// <reference types="vite/client" />
/**
 * This oracle owns what a machine step saves: what `send`, `trySend`, `create`
 * and `tryCreate` return or throw, and what the app's tables and the
 * component's history hold after each mutation, as the step's links and its
 * effect's `create`s are delivered. It owns those four in
 * `src/client/machine.ts`, with the step, the delivery mutation and the builders.
 *
 * ```ts
 * await cell.send(ctx, id, { type: "GO" })    // → throws { code: "GUARD_BLOCKED", message, reasons: [the guard's sentence] }, nothing saved, when its guard says no
 * await cell.trySend(ctx, id, { type: "GO" }) // → { status: "rejected", code, reasons }: the same refusal, as a value
 * await cell.trySend(ctx, id, { type: "GO" }) // → throws LINK_REFUSED, and the mutation fails even if caught, when a rollback link below it is refused
 * await cell.send(ctx, id, { type: "GO" })    // → { from, to, created }: `to` where the row is after its links; a refused ignore branch undone and recorded as "ignored"
 * await cell.send(ctx, id, { type: "GO" })    // → throws LINK_DEPTH past 4 deep, or LINK_BUDGET past 100 links, whatever each link's policy
 * ```
 *
 * Why does a `trySend` throw? `rejected` is only for the row's own refusal:
 * once the step has saved its row, a refusal by a rollback link (or a create)
 * below it leaves nothing to return, so the whole mutation fails, even in a
 * handler that catches it. And why does a step fail with LINK_BUDGET when the
 * ignore branch that spent most of its links was refused and undone?
 *
 * Every call is a tree. The step saves its row, then runs its links in
 * declared order: a rollback link's receiver steps inline below it, as do the
 * rows its effect creates, and each ignore link's receiver is a branch of its
 * own. The boundary: a refusal anywhere below discards everything up to the
 * nearest ignore branch, or the whole mutation if there is none. The budget:
 * the tree's link deliveries, at most 4 deep and 100 in all, counted across
 * every branch, refused or not; a limit is a failure, not a refusal, so no
 * boundary stops it.
 *
 * The laws, each over every history of calls through the catalog's builders:
 * a refusal saves nothing (README "Refusals": `send` and `create` throw
 * `ConvexError({ code, message, reasons })` "before anything is written",
 * `trySend` and `tryCreate` return `{ status: "rejected", code, reasons }`);
 * rollback is all or nothing ("`rollback` means both steps happen or neither
 * does"), and a refused rollback link below a `trySend` throws LINK_REFUSED
 * and fails the mutation even when caught (decision by Mike Cann (GitHub
 * mikecann), 2026-12-08); ignore keeps the sender's step ("a refusal over
 * there doesn't undo this step, and history records why"), with one "ignored"
 * fact naming each refusal; an accepted step ends where the rules say, its
 * links in order, each seeing what the earlier ones did, and never throws
 * within the limits; history has one fact per saved step, in order, naming
 * who sent it; and the limits hold whatever the policy ("Links go 4 deep and
 * 100 per step"), while rows an effect creates don't count. A broken law
 * shows as a row, a note or a history fact that a discarded step left behind,
 * or one an ignored refusal took with it, or a call that returns where it
 * should throw.
 *
 * Two test-only machines on one table, `cell` and `tag`
 * (fixtures/oracle.machines.fixture.ts), do what a history's script says: whose
 * role check fails, where each guard stops, which rows each of a working
 * step's four links picks, and which creates are refused or caught. The model
 * runs the same script through the tree rule above, snapshotting the world at
 * each ignore branch and restoring the whole mutation on a failure, and never
 * reads production. The driver runs each mutation through `mutation` or
 * `internalMutation`, then records its returned value or thrown error, every
 * row, the notes table and the whole history, with IDs written as row names.
 * Each law's check compares the mutations in its domain.
 *
 * Limits: histories use the catalog's builders only; with Convex's own
 * builders a send that fails after writing half-saves when the handler
 * catches it, and that is not judged here. Sends go only to rows the setup
 * made, so NOT_FOUND, INVALID_EVENT, INTERNAL_ONLY, CONCURRENT_SEND and
 * WRAPPED_DB never arise. No timers, operator sends, purges, or machines
 * with `history: false`. NOT_ACCEPTED's reasons and every message are
 * checked only as strings, and an "ignored" reason only for the receiver and
 * event it names and the guard's or caller's sentence it carries, as the rest
 * of their wording is the code's. Whether the role check
 * or the state answers first, and which of two failures a doomed mutation
 * throws, are left open: either is accepted. Notes are compared as a set.
 */
import { convexTest, type TestConvex } from "convex-test";
import { ConvexError } from "convex/values";
import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from "@tanstack/oracles";
import { register } from "../test.js";
import schema from "./fixtures/oracle.schema.fixture.js";
import { cell, LINKS, oracleMachines, resetScript, script, tag, WHY } from "./fixtures/oracle.machines.fixture.js";

// ------------------------------------------------------------------ Histories
//
// A history is a few rows, a script, and a few mutations of one or two calls.
// Rows are indexes into `rows` (taken modulo its length), so every send names
// a row the setup made. A link's targets are rows too, and may repeat.

const HANDLED = ["GO", "POKE", "GROW", "HOP_R", "HOP_I", "SPROUT"] as const;
type Handled = (typeof HANDLED)[number];
type LinkEvent = (typeof LINKS)[number]["event"];
type Call = { op: "send" | "trySend" | "create" | "tryCreate"; row: number; event: "GO" | "POKE" | "GROW" | "SHUT" | "TAG"; via: "cell" | "tag"; deny: boolean; unwelcome: boolean };
type History = {
  rows: { shut: boolean; marked: boolean; denied: boolean; barren: boolean; catching: boolean }[];
  caps: { row: number; event: Handled; cap: number }[];
  links: { row: number; event: Handled; link: LinkEvent; targets: number[] }[];
  mutations: { internal: boolean; catching: boolean; calls: Call[] }[];
};

// One in four: a refusal on every row would leave little else.
const rare = fc.nat({ max: 3 }).map(
  (n) => n === 0,
  (value) => {
    if (typeof value !== "boolean") throw new Error("not a boolean");
    return value ? 0 : 1;
  },
);
// Mostly sends, mostly of events whose steps link: those are where the tree is.
const weighted = <const T extends string>(often: readonly T[], seldom: readonly T[]) => fc.oneof({ arbitrary: fc.constantFrom(...often), weight: 3 }, { arbitrary: fc.constantFrom(...seldom), weight: 1 });
const call = fc.record({
  op: weighted(["send", "trySend"], ["create", "tryCreate"]),
  row: fc.nat({ max: 3 }),
  event: weighted(["GO", "POKE", "GROW"], ["SHUT", "TAG"]),
  via: fc.constantFrom("cell", "tag"),
  deny: rare,
  unwelcome: rare,
});
const historyArb: fc.Arbitrary<History> = fc.record({
  rows: fc.array(fc.record({ shut: rare, marked: rare, denied: rare, barren: rare, catching: fc.boolean() }), { minLength: 1, maxLength: 4 }),
  caps: fc.array(fc.record({ row: fc.nat({ max: 3 }), event: fc.constantFrom(...HANDLED), cap: fc.nat({ max: 4 }) }), { maxLength: 4 }),
  links: fc.array(
    fc.record({
      row: fc.nat({ max: 3 }),
      event: weighted(["GO", "HOP_R", "HOP_I"], ["POKE", "GROW", "SPROUT"]),
      link: fc.constantFrom(...LINKS.map((link) => link.event)),
      targets: fc.array(fc.nat({ max: 3 }), { minLength: 1, maxLength: 101, size: "xsmall" }),
    }),
    { maxLength: 8 },
  ),
  mutations: fc.array(fc.record({ internal: fc.boolean(), catching: fc.boolean(), calls: fc.array(call, { minLength: 1, maxLength: 2 }) }), { minLength: 1, maxLength: 8 }),
});

// ------------------------------------------------------------------ The plan

type PlanCall = { op: "send" | "trySend"; machine: "cell" | "tag"; row: string; event: string } | { op: "create" | "tryCreate"; machine: "cell" | "tag"; name: string };
const isCreate = (call: PlanCall): call is Extract<PlanCall, { name: string }> => "name" in call;
type PlanMutation = { internal: boolean; catching: boolean; calls: PlanCall[] };
type Script = { denied: string[]; unwelcome: string[]; barren: string[]; catching: string[]; caps: Record<string, number>; links: Record<string, string[]> };
type Plan = { setup: PlanMutation; script: Script; mutations: PlanMutation[] };
const emptyScript = (): Script => ({ denied: [], unwelcome: [], barren: [], catching: [], caps: {}, links: {} });

// Legality lives here: a `server` event goes through `internalMutation`, so
// from `mutation` a POKE is a GO (INTERNAL_ONLY is not this oracle's), and a
// create names a fresh row, `n<mutation>.<call>`.
function resolve(history: History): Plan {
  const names = history.rows.map((_, index) => `r${index}`);
  const at = (index: number) => names[index % names.length];
  const flagged = (flag: keyof History["rows"][number]) => names.filter((_, index) => history.rows[index][flag]);
  const script: Script = { ...emptyScript(), denied: flagged("denied"), barren: flagged("barren"), catching: flagged("catching") };
  for (const cap of history.caps) script.caps[`${at(cap.row)} ${cap.event}`] = cap.cap;
  for (const link of history.links) (script.links[`${at(link.row)} ${link.event} ${link.link}`] ??= []).push(...link.targets.map(at));
  const setup: PlanMutation = {
    internal: false,
    catching: false,
    calls: [
      ...names.map((name) => ({ op: "create" as const, machine: "cell" as const, name })),
      ...names.filter((_, index) => history.rows[index].shut).map((row) => ({ op: "send" as const, machine: "cell" as const, row, event: "SHUT" })),
      ...names.filter((_, index) => history.rows[index].marked).map((row) => ({ op: "send" as const, machine: "tag" as const, row, event: "TAG" })),
    ],
  };
  const mutations = history.mutations.map((mutation, m) => ({
    internal: mutation.internal,
    catching: mutation.catching,
    calls: mutation.calls.map((each, c): PlanCall => {
      if (each.op === "create" || each.op === "tryCreate") {
        const name = `n${m}.${c}`;
        if (each.deny) script.denied.push(name);
        if (each.unwelcome) script.unwelcome.push(name);
        return { op: each.op, machine: each.via, name };
      }
      const event = each.event === "POKE" && !mutation.internal ? "GO" : each.event;
      return { op: each.op, machine: event === "TAG" ? "tag" : "cell", row: at(each.row), event };
    }),
  }));
  return { setup, script, mutations };
}

// ------------------------------------------------------------------ The model
//
// A pure step function over the world (model style 4), with allowed sets
// (style 6) where the README leaves a choice open. Its rules, each a sentence
// of a law or of the script:
// - a row's own refusal (role, state, guard) writes nothing and is the call's answer (law 1);
// - an accepted step writes its note and its state, records its fact, then runs its links in order (laws 4, 5);
// - a rollback link's or a create's refusal is a failure below: it unwinds to the nearest ignore boundary (laws 2, 3);
// - an ignore link runs on a snapshot, restored when anything fails below it; a refusal is then recorded, anything else goes on up (law 3);
// - each delivery is one hop: past 4 deep or past 100 in the call, a limit failure that no boundary stops (law 6);
// - a mutation that ends with a failure, or an uncaught refusal, is restored whole (laws 1, 2, 6).
// Added, not found: a link's script names rows that may not exist, and picks
// none for those; that is the fixture's rule, not the library's.

const MAX_DEPTH = 4;
const BUDGET = 100;
type Kind = "open" | "held" | "shut";
type Row = { name: string; cell: { kind: Kind; n: number }; tag: "plain" | "marked" };
/** An ignored link's refusal: the row that refused, and the event it was sent. */
/** `why` lists the answers the refusal may have given: its text must carry every sentence of one of them. */
type IgnoredReason = { refused: string; event: string; why: string[][] };
type Fact = { kind: "step" | "ignored"; event: string; from: string; to: string; by: string; reasons: (string | IgnoredReason)[] };
type World = { rows: Row[]; notes: string[]; history: Record<string, Fact[]> };
/** One answer the contract allows for a refusal: its code, and its reasons when the README fixes them. */
type Choice = { code: string; reasons?: string[] };
type CallExpect = { value: unknown } | { rejected: Choice[] } | { caught: Choice[]; own: boolean };
type MutationExpect = { committed: true; calls: CallExpect[] } | { committed: false; error: Choice[]; own: boolean };
/** Which laws a mutation is in the domain of. */
type Shape = { own: boolean; onlyRefusals: boolean; below: boolean; limit: boolean; ignored: boolean; done: boolean };
type Expected = { setup: World; mutations: { outcome: MutationExpect; world: World; shape: Shape }[]; reach: string[] };

const whyOf = (choices: Choice[]) => choices.map((choice) => choice.reasons ?? []);

/** A failure below a step: a refusal by a rollback link or a create, or a limit. */
class Doom {
  constructor(
    readonly origin: "link" | "create" | "limit",
    readonly codes: string[],
    /** For a refusal: the reasons each answer the contract allows would give. */
    readonly why: string[][] = [],
  ) {}
  get refusal() {
    return this.origin !== "limit";
  }
}
type StepResult = { done: { from: string; to: string; created: string[] } } | { refused: Choice[] };
const clone = <T>(value: T): T => structuredClone(value);
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);
/** The world as the check compares it: rows by name, notes as a set. */
const settled = (world: World): World => ({ ...clone(world), rows: clone(world.rows).sort(byName), notes: [...world.notes].sort() });

function model(plan: Plan): Expected {
  const reach = new Set<string>();
  let world: World = { rows: [], notes: [], history: {} };
  let rules = emptyScript();
  const rowOf = (name: string) => world.rows.find((row) => row.name === name);
  const note = (text: string) => world.notes.push(text);
  const fact = (machine: string, name: string, item: Fact) => (world.history[`${machine} ${name}`] ??= []).push(item);
  const welcome = (name: string) => !rules.unwelcome.includes(name) && !rules.barren.includes(name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "");
  // What one top-level call spends: its budget, and what it reached.
  type Run = { left: number; deepest: number; ignored: boolean; kept: boolean; creates: number };

  function birth(name: string, by: string, via: "cell" | "tag"): { done: { id: string; to: string } } | { refused: Choice[] } {
    if (by === "user" && rules.denied.includes(name)) return { refused: [{ code: "NOT_ALLOWED", reasons: [WHY.user] }] };
    if (!welcome(name)) return { refused: [{ code: "GUARD_BLOCKED", reasons: [WHY.welcome] }] };
    const event = by === "user" ? "MAKE" : "BORN";
    note(`born ${name}`);
    world.rows.push({ name, cell: { kind: "open", n: 0 }, tag: "plain" });
    fact("cell", name, { kind: "step", event, from: "start", to: "open", by, reasons: [] });
    fact("tag", name, { kind: "step", event, from: "start", to: "plain", by, reasons: [] });
    return { done: { id: name, to: via === "cell" ? "open" : "plain" } };
  }

  function step(machine: "cell" | "tag", name: string, event: string, by: string, depth: number, run: Run): StepResult {
    const row = rowOf(name)!;
    if (machine === "tag") {
      if (row.tag === "marked") return { refused: [{ code: "NOT_ACCEPTED" }] };
      row.tag = "marked";
      fact("tag", name, { kind: "step", event, from: "plain", to: "marked", by, reasons: [] });
      return { done: { from: "plain", to: "marked", created: [] } };
    }
    // The role check runs before any guard (README "The pieces"); whether it or the state answers first is open.
    const choices: Choice[] = [];
    if (by === "user" && rules.denied.includes(name)) choices.push({ code: "NOT_ALLOWED", reasons: [WHY.user] });
    if (row.cell.kind === "shut") choices.push({ code: "NOT_ACCEPTED" });
    if (choices.length) return { refused: choices };
    const { kind: from, n } = row.cell;
    if (event === "SHUT") {
      row.cell = { kind: "shut", n };
      fact("cell", name, { kind: "step", event, from, to: "shut", by, reasons: [] });
      return { done: { from, to: "shut", created: [] } };
    }
    if (!(n < (rules.caps[`${name} ${event}`] ?? Infinity))) return { refused: [{ code: "GUARD_BLOCKED", reasons: [WHY.ready] }] };
    note(`${name} ${event} ${n}`);
    const created: string[] = [];
    if (event === "GROW" || event === "SPROUT") {
      const child = `${name}/${n}`;
      // A refused create fails the step whether or not the effect catches it.
      const born = birth(child, `cell:${name}`, "cell");
      if ("refused" in born) {
        if (rules.catching.includes(name)) reach.add("a refused create the effect caught");
        throw new Doom("create", ["LINK_REFUSED"], whyOf(born.refused));
      }
      created.push(child);
      run.creates++;
    }
    const to = from === "open" ? "held" : "open";
    row.cell = { kind: to, n: n + 1 };
    fact("cell", name, { kind: "step", event, from, to, by, reasons: [] });
    const ignored: IgnoredReason[] = [];
    const touched = new Set<string>();
    for (const link of LINKS) {
      // The link's rows are picked once, from the rows there are by then.
      const targets = (rules.links[`${name} ${event} ${link.event}`] ?? []).filter((target) => rowOf(target));
      for (const target of targets) {
        const deep = depth + 1 > MAX_DEPTH;
        const broke = run.left - 1 < 0;
        if (deep || broke) throw new Doom("limit", [...(deep ? ["LINK_DEPTH"] : []), ...(broke ? ["LINK_BUDGET"] : [])]);
        run.left--;
        run.deepest = Math.max(run.deepest, depth + 1);
        if (target === name) reach.add("a link to its own row");
        if (touched.has(target)) reach.add("a second link to a row sees the first");
        touched.add(target);
        if (link.onRefused === "rollback") {
          const answer = step(link.machine, target, link.event, `cell:${name}`, depth + 1, run);
          if ("refused" in answer) throw new Doom("link", ["LINK_REFUSED"], whyOf(answer.refused));
          continue;
        }
        const saved = clone(world);
        let why: string[][] | undefined;
        const left = run.left;
        try {
          const answer = step(link.machine, target, link.event, `cell:${name}`, depth + 1, run);
          if ("refused" in answer) why = whyOf(answer.refused);
          else if (run.left < left) run.kept = true;
        } catch (error) {
          // The branch is a sub-transaction: whatever fails in it, its writes go.
          world = saved;
          if (!(error instanceof Doom) || !error.refusal) throw error;
          reach.add(error.origin === "create" ? "an ignore branch's create refused" : "an ignore branch refused below its receiver");
          why = error.why;
        }
        if (why) {
          world = saved;
          run.ignored = true;
          reach.add("an ignore link refused");
          ignored.push({ refused: target, event: link.event, why });
        }
      }
    }
    if (ignored.length) fact("cell", name, { kind: "ignored", event, from, to, by, reasons: ignored });
    const now = rowOf(name)!.cell.kind;
    if (now !== to) reach.add("links moved the sender's row");
    return { done: { from, to: now, created } };
  }

  function runMutation(mutation: PlanMutation): { outcome: MutationExpect; shape: Shape } {
    const before = clone(world);
    const calls: CallExpect[] = [];
    const doomed = new Set<string>();
    const shape: Shape = { own: false, onlyRefusals: true, below: false, limit: false, ignored: false, done: false };
    for (const each of mutation.calls) {
      const run: Run = { left: BUDGET, deepest: 0, ignored: false, kept: false, creates: 0 };
      try {
        let result: { value: unknown } | { refused: Choice[] };
        if (isCreate(each)) {
          const born = birth(each.name, "user", each.machine);
          if (each.machine === "tag" && "done" in born) reach.add("a create through the row's other machine");
          result = "refused" in born ? born : { value: { ...(each.op === "tryCreate" ? { status: "done" } : {}), id: born.done.id, from: "start", to: born.done.to } };
        } else {
          const by = each.event === "POKE" ? "server" : "user";
          if (by === "server") reach.add("a server event");
          const stepped = step(each.machine, each.row, each.event, by, 0, run);
          if ("refused" in stepped) result = stepped;
          else {
            const { from, to, created } = stepped.done;
            result = { value: { ...(each.op === "trySend" ? { status: "done" } : {}), from, to, created: created.length ? { cells: created } : {} } };
            if (created.length) reach.add("a create on a table two machines share");
          }
        }
        if ("value" in result) {
          if (run.ignored) shape.ignored = true;
          shape.done = true;
          shape.onlyRefusals = false;
          if (run.deepest === MAX_DEPTH) reach.add("links 4 deep");
          if (run.left === 0) reach.add(run.creates ? "100 links and a create" : "100 links");
          calls.push(result);
          continue;
        }
        shape.own = true;
        const codes = result.refused.map((choice) => choice.code).join(" or ");
        reach.add(`refused: ${codes}`);
        if (each.op === "create" || each.op === "tryCreate") reach.add("a create refused");
        if (each.op === "trySend" || each.op === "tryCreate") {
          reach.add("a refusal returned");
          calls.push({ rejected: result.refused });
        } else if (mutation.catching) {
          reach.add("a refusal caught");
          calls.push({ caught: result.refused, own: true });
          note("caught");
        } else {
          reach.add("a refusal thrown");
          world = before;
          return { outcome: { committed: false, error: result.refused, own: true }, shape };
        }
      } catch (error) {
        if (!(error instanceof Doom)) throw error;
        shape.onlyRefusals = false;
        if (error.refusal) shape.below = true;
        else shape.limit = true;
        for (const code of error.codes) {
          doomed.add(code);
          reach.add(`failed: ${code}`);
        }
        if (error.refusal && (each.op === "trySend" || each.op === "tryCreate")) reach.add("a refusal below a trySend");
        if (error.codes.includes("LINK_BUDGET") && run.ignored) reach.add("a refused branch's links counted");
        if (error.codes.includes("LINK_BUDGET") && run.kept) reach.add("an accepted ignore branch's links counted");
        if (!mutation.catching) {
          world = before;
          return { outcome: { committed: false, error: error.codes.map((code) => ({ code })), own: false }, shape };
        }
        if (error.refusal) reach.add("a refusal below, caught by the handler");
        calls.push({ caught: error.codes.map((code) => ({ code })), own: false });
        note("caught");
      }
    }
    if (doomed.size) {
      world = before;
      return { outcome: { committed: false, error: [...doomed].map((code) => ({ code })), own: false }, shape };
    }
    return { outcome: { committed: true, calls }, shape };
  }

  runMutation(plan.setup);
  const setup = settled(world);
  reach.clear();
  rules = plan.script;
  const mutations = plan.mutations.map((mutation) => {
    const { outcome, shape } = runMutation(mutation);
    return { outcome, world: settled(world), shape };
  });
  return { setup, mutations, reach: [...reach] };
}

// ------------------------------------------------------------------ The driver
//
// A fresh convex-test per history, with the component registered as an app
// has it. Each mutation goes through the catalog's own builder, whose check
// runs as the handler returns; a catching handler records each error it
// caught and writes a note, so a mutation that commits anyway shows it. After
// each mutation the driver reads every row, every note and the component's
// whole history, and writes each ID as its row's name, so two runs of one
// history record the same trace.

const modules = import.meta.glob(["./_generated/*.ts", "./fixtures/oracle.*.fixture.ts"]);
type Test = TestConvex<typeof schema>;
type HistoryRow = { machine: string; subject: string; kind: string; event: string; from: string; to: string; by: string; reasons: string[] };
type Component = { runInComponent<R>(path: string, fn: (ctx: { db: { query(table: "history"): { collect(): Promise<HistoryRow[]> } } }) => Promise<R>): Promise<R> };

async function readWorld(t: Test) {
  const rows = await t.run(async (ctx) => await ctx.db.query("cells").collect());
  const notes = await t.run(async (ctx) => await ctx.db.query("notes").collect());
  const facts = await (t as unknown as Component).runInComponent("stateMachines", async (ctx) => await ctx.db.query("history").collect());
  const ids = new Map(rows.map((row) => [row.name, row._id as string]));
  const named = (text: string) => rows.reduce((each, row) => each.replaceAll(row._id, row.name), text);
  const history: Record<string, unknown[]> = {};
  for (const { machine, subject, kind, event, from, to, by, reasons } of facts) (history[`${machine} ${named(subject)}`] ??= []).push({ kind, event, from, to, by: named(by), reasons: reasons.map(named) });
  const world = {
    rows: rows.map((row) => ({ name: row.name, cell: { kind: row.cellState.kind, n: row.cellState.n }, tag: row.tagState.kind })).sort(byName),
    notes: notes.map((row) => row.note).sort(),
    history,
  };
  return { world, ids, named };
}

/** A thrown error as data: a ConvexError's data, or anything else as a bug. */
function errorOf(error: unknown) {
  const data = error instanceof ConvexError ? error.data : (error as { data?: unknown } | null)?.data;
  return data && typeof data === "object" && "code" in data ? { ...(data as object) } : { bug: error instanceof Error ? error.message : String(error) };
}
const renamed = (value: unknown, named: (text: string) => string): unknown =>
  typeof value === "string" ? named(value) : Array.isArray(value) ? value.map((item) => renamed(item, named)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renamed(item, named)])) : value;

// A row created earlier in the same mutation (the setup's) is known by name from then on.
async function invoke(ctx: object, call: PlanCall, ids: Map<string, string>) {
  const machine = (call.machine === "cell" ? cell : tag) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  if (!isCreate(call)) return await machine[call.op](ctx, ids.get(call.row), { type: call.event });
  const result = (await machine[call.op](ctx, { name: call.name }, { type: "MAKE" })) as { id?: string };
  if (result.id) ids.set(call.name, result.id);
  return result;
}

async function runMutation(t: Test, mutation: PlanMutation, known: Map<string, string>) {
  const ids = new Map(known);
  const handler = async (ctx: { db: { insert(table: "notes", value: { note: string }): Promise<unknown> } }) => {
    const calls: unknown[] = [];
    for (const call of mutation.calls) {
      if (!mutation.catching) {
        calls.push({ value: await invoke(ctx, call, ids) });
        continue;
      }
      try {
        calls.push({ value: await invoke(ctx, call, ids) });
      } catch (error) {
        calls.push({ caught: errorOf(error) });
        await ctx.db.insert("notes", { note: "caught" });
      }
    }
    return calls;
  };
  const builder = (mutation.internal ? oracleMachines.internalMutation : oracleMachines.mutation) as unknown as (definition: object) => { _handler(ctx: unknown, args: object): Promise<unknown> };
  const registered = builder({ args: {}, handler });
  try {
    return { committed: true, calls: await t.mutation(async (ctx) => await registered._handler(ctx, {})) };
  } catch (error) {
    return { committed: false, error: errorOf(error) };
  }
}

async function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void) {
  const t = convexTest(schema, modules);
  register(t);
  resetScript();
  try {
    await runMutation(t, plan.setup, new Map());
    Object.assign(script, clone(plan.script));
    let { world, ids, named } = await readWorld(t);
    observe("setup", world);
    for (const [index, mutation] of plan.mutations.entries()) {
      const outcome = await runMutation(t, mutation, ids);
      ({ world, ids, named } = await readWorld(t));
      observe(`mutation ${index}`, renamed(outcome, named));
      observe(`world ${index}`, world);
    }
  } finally {
    resetScript();
  }
}

// ------------------------------------------------------------------ The check
//
// Each law compares the mutations in its domain, from the model's shape of
// each: the refusals' own calls, the mutations a refusal below or a limit
// fails, the ones that commit with an ignored refusal or a step done, and
// history at every checkpoint. A choice the contract leaves open is an
// allowed set; anything else is exact.

const LAW = {
  refusal: "a refusal saves nothing",
  rollback: "rollback is all or nothing",
  ignore: "ignore keeps the sender's step",
  accepted: "an accepted step ends where the rules say",
  history: "history has one fact per saved step",
  limits: "the limits hold whatever the policy",
} as const;
type Law = keyof typeof LAW;
type Loose = Record<string, unknown>;

const tokens = (text: string) => text.split(/[\s:,]+/);
/** An "ignored" reason names its receiver and the event it refused, and says why: then it reads as the model's reason. */
function readHistory(observed: unknown, expected: World["history"]) {
  if (!observed || typeof observed !== "object") return observed;
  return Object.fromEntries(
    Object.entries(observed as Record<string, Fact[]>).map(([key, facts]) => [
      key,
      facts.map((item, index) => {
        const owed = expected[key]?.[index];
        if (item.kind !== "ignored" || owed?.kind !== "ignored") return item;
        const reasons = item.reasons.map((reason, at) => {
          const named = owed.reasons[at] as IgnoredReason | undefined;
          const says = typeof reason === "string" && named && tokens(reason).includes(named.refused) && tokens(reason).includes(named.event);
          return says && named.why.some((answer) => answer.every((sentence) => reason.includes(sentence))) ? named : reason;
        });
        return { ...item, reasons };
      }),
    ]),
  );
}
const whole = (observed: unknown, expected: World) => {
  const world = observed as Loose | undefined;
  return world && { ...world, history: readHistory(world.history, expected.history) };
};
const tables = (world: unknown) => {
  const { rows, notes } = (world ?? {}) as Loose;
  return { rows, notes };
};

/** Why an error doesn't match any allowed refusal, or undefined when it does. */
function unlike(error: unknown, choices: Choice[], own: boolean, keys: string[]): string | undefined {
  const data = (error ?? {}) as Loose;
  const choice = choices.find((item) => item.code === data.code);
  if (!choice) return `its code is ${String(data.code ?? JSON.stringify(data))}, not ${choices.map((item) => item.code).join(" or ")}`;
  if (!own) return undefined;
  if (JSON.stringify(Object.keys(data).sort()) !== JSON.stringify(keys)) return `it has ${Object.keys(data).sort().join(", ")}, not ${keys.join(", ")}`;
  if ("message" in data && typeof data.message !== "string") return "its message isn't a string";
  const reasons = data.reasons;
  if (choice.reasons) return JSON.stringify(reasons) === JSON.stringify(choice.reasons) ? undefined : `its reasons are ${JSON.stringify(reasons)}, not ${JSON.stringify(choice.reasons)}`;
  return Array.isArray(reasons) && reasons.length && reasons.every((reason) => typeof reason === "string") ? undefined : "its reasons aren't sentences";
}
const THROWN = ["code", "message", "reasons"];
const REJECTED = ["code", "reasons", "status"];
function unlikeCall(observed: unknown, owed: CallExpect): string | undefined {
  const call = (observed ?? {}) as Loose;
  if ("value" in owed) return "value" in call && JSON.stringify(sorted(call.value)) === JSON.stringify(sorted(owed.value)) ? undefined : "it isn't the step's result";
  if ("rejected" in owed) {
    const value = call.value as Loose | undefined;
    if (!value || value.status !== "rejected") return "it didn't return a rejection";
    return unlike(value, owed.rejected, true, REJECTED);
  }
  if (!("caught" in call)) return "nothing was thrown";
  return unlike(call.caught, owed.caught, owed.own, THROWN);
}
const sorted = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sorted(item)])) : value;
const LIMITS = ["LINK_DEPTH", "LINK_BUDGET"];
const limitCodes = (outcome: unknown) => {
  const { error, calls } = (outcome ?? {}) as { error?: Loose; calls?: Loose[] };
  return [error?.code, ...(calls ?? []).map((call) => (call.caught as Loose | undefined)?.code)].filter((code) => LIMITS.includes(code as string));
};

function check(law: Law) {
  const name = LAW[law];
  return (_plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const at = (checkpoint: string) => trace.find((item) => item.checkpoint === checkpoint);
    const setup = at("setup");
    if (setup && law === "accepted") {
      const found = differs("setup", name, tables(setup.value), tables(expected.setup));
      if (found) return found;
    }
    if (setup && law === "history") {
      const found = differs("setup", name, readHistory((setup.value as Loose).history, expected.setup.history), expected.setup.history);
      if (found) return found;
    }
    for (const [index, { outcome, world, shape }] of expected.mutations.entries()) {
      const [ran, after] = [at(`mutation ${index}`), at(`world ${index}`)];
      if (!ran || !after) break;
      const observed = ran.value as { committed: boolean; calls?: unknown[]; error?: unknown };
      const checkpoint = `mutation ${index}`;
      const wrong = (difference: string) => violation(checkpoint, difference, name, { actual: observed, expected: outcome });
      const sameWorld = (project: (world: unknown) => unknown = (each) => whole(each, world)) => differs(`world ${index}`, name, project(after.value), project(world));
      // The mutation failed, as the model says, with one of the codes it allows.
      const failed = (owed: Extract<MutationExpect, { committed: false }>) => {
        if (observed.committed) return wrong("the mutation committed");
        const why = unlike(observed.error, owed.error, owed.own, THROWN);
        return why ? wrong(`the mutation's error: ${why}`) : undefined;
      };
      let found: Verdict | undefined;
      if (law === "refusal" && shape.own) {
        if (!outcome.committed && outcome.own) found = failed(outcome) ?? sameWorld();
        else if (outcome.committed && observed.committed)
          for (const [call, owed] of outcome.calls.entries()) {
            if ("value" in owed) continue;
            const why = unlikeCall(observed.calls?.[call], owed);
            if (why) return wrong(`call ${call}: ${why}`);
          }
        else if (outcome.committed && shape.onlyRefusals) found = wrong("a refusal failed the mutation");
        if (!found && outcome.committed && shape.onlyRefusals) found = sameWorld();
      }
      if (law === "rollback" && shape.below && !outcome.committed) found = failed(outcome) ?? sameWorld();
      if (law === "limits") {
        if (shape.limit && !outcome.committed) found = failed(outcome) ?? sameWorld();
        else if (limitCodes(observed).length) found = wrong(`${limitCodes(observed).join(", ")} within the limits`);
      }
      if (law === "ignore" && shape.ignored && outcome.committed) found = (observed.committed ? undefined : wrong("the mutation failed")) ?? sameWorld();
      if (law === "accepted" && shape.done && outcome.committed) {
        if (!observed.committed) return wrong(`an accepted step threw: ${JSON.stringify(observed.error)}`);
        for (const [call, owed] of outcome.calls.entries()) {
          if (!("value" in owed)) continue;
          const actual = observed.calls?.[call] as Loose | undefined;
          found ??= differs(checkpoint, name, sorted(actual), sorted(owed), `call ${call} isn't the step's result`);
        }
        found ??= sameWorld(tables);
      }
      if (law === "history") found = sameWorld((each) => readHistory((each as Loose | undefined)?.history, world.history));
      if (found) return found;
    }
    return pass;
  };
}

// ------------------------------------------------------------------ Reach
//
// Every state a law needs has a constructed history that enters it: the
// boundaries (4 deep and 5, 100 links and 101, a refused branch that spent
// the budget), and each way a refusal or a link can end. The model names the
// states a history entered from the plan alone. A constructed history keeps
// the generated history's mutations after its own, where the budget allows.

const REACH = [
  "refused: NOT_ALLOWED",
  "refused: NOT_ACCEPTED",
  "refused: GUARD_BLOCKED",
  "refused: NOT_ALLOWED or NOT_ACCEPTED",
  "a refusal thrown",
  "a refusal returned",
  "a refusal caught",
  "a create refused",
  "failed: LINK_REFUSED",
  "a refusal below a trySend",
  "a refusal below, caught by the handler",
  "a refused create the effect caught",
  "an ignore link refused",
  "an ignore branch refused below its receiver",
  "an ignore branch's create refused",
  "a link to its own row",
  "links moved the sender's row",
  "a second link to a row sees the first",
  "a create on a table two machines share",
  "a create through the row's other machine",
  "a server event",
  "links 4 deep",
  "failed: LINK_DEPTH",
  "100 links",
  "failed: LINK_BUDGET",
  "a refused branch's links counted",
  "an accepted ignore branch's links counted",
  "100 links and a create",
] as const;
type State = (typeof REACH)[number];

const row = (flags: Partial<History["rows"][number]> = {}) => ({ shut: false, marked: false, denied: false, barren: false, catching: false, ...flags });
const rows = (...flags: Partial<History["rows"][number]>[]) => flags.map(row);
const sendCall = (op: "send" | "trySend", at: number, event: Call["event"]): Call => ({ op, row: at, event, via: "cell", deny: false, unwelcome: false });
const createCall = (op: "create" | "tryCreate", via: "cell" | "tag", flags: { deny?: boolean; unwelcome?: boolean } = {}): Call => ({ op, row: 0, event: "GO", via, deny: !!flags.deny, unwelcome: !!flags.unwelcome });
const inMutation = (calls: Call[], options: { internal?: boolean; catching?: boolean } = {}) => ({ internal: !!options.internal, catching: !!options.catching, calls });
const link = (at: number, event: Handled, via: LinkEvent, targets: number[]) => ({ row: at, event, link: via, targets });
const times = (count: number, at: number) => Array.from({ length: count }, () => at);

type Scenario = { name: string; enters: State[]; tail?: boolean } & Partial<Omit<History, "mutations">> & { mutations: History["mutations"] };
const scenario = ({ name, enters, tail = true, ...parts }: Scenario) => ({
  name,
  enters,
  build: (base: History): History => ({
    rows: parts.rows ?? rows({}, {}, {}, {}),
    caps: parts.caps ?? [],
    links: parts.links ?? [],
    mutations: [...parts.mutations, ...(tail ? base.mutations : [])].slice(0, 8),
  }),
});

const SCENARIOS = {
  deniedSend: scenario({ name: "a denied row's send throws NOT_ALLOWED", enters: ["refused: NOT_ALLOWED", "a refusal thrown"], rows: rows({ denied: true }, {}), mutations: [inMutation([sendCall("send", 0, "GO")])] }),
  shutTrySend: scenario({ name: "a shut row's trySend returns NOT_ACCEPTED", enters: ["refused: NOT_ACCEPTED", "a refusal returned"], rows: rows({ shut: true }, {}), mutations: [inMutation([sendCall("trySend", 0, "GO")])] }),
  guardCaught: scenario({
    name: "a guard's refusal is caught, and the handler goes on",
    enters: ["refused: GUARD_BLOCKED", "a refusal caught"],
    caps: [{ row: 0, event: "GO", cap: 0 }],
    mutations: [inMutation([sendCall("send", 0, "GO"), sendCall("send", 1, "GO")], { catching: true })],
  }),
  createRefused: scenario({
    name: "creates refused by the start's guard and by the role",
    enters: ["a create refused", "refused: GUARD_BLOCKED", "refused: NOT_ALLOWED"],
    mutations: [inMutation([createCall("tryCreate", "cell", { unwelcome: true }), createCall("create", "tag", { deny: true })], { catching: true })],
  }),
  roleAndState: scenario({ name: "a denied, shut row: the role or the state answers", enters: ["refused: NOT_ALLOWED or NOT_ACCEPTED"], rows: rows({ denied: true, shut: true }), mutations: [inMutation([sendCall("trySend", 0, "GO")])] }),
  rollbackRefused: scenario({
    name: "a rollback link two rows down is refused by the row's other machine",
    enters: ["failed: LINK_REFUSED"],
    rows: rows({}, { marked: true }, {}),
    links: [link(0, "GO", "HOP_R", [1]), link(1, "HOP_R", "HOP_I", [2]), link(1, "HOP_R", "MARK", [1])],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  rollbackUnderTry: scenario({
    name: "a rollback link refused below a trySend, the handler catching",
    enters: ["a refusal below a trySend", "a refusal below, caught by the handler"],
    rows: rows({}, { shut: true }, {}),
    links: [link(0, "GO", "HOP_R", [1])],
    mutations: [inMutation([sendCall("trySend", 0, "GO"), sendCall("send", 2, "GO")], { catching: true })],
  }),
  createCaught: scenario({
    name: "a create refused inside an effect that catches it",
    enters: ["a refused create the effect caught", "failed: LINK_REFUSED"],
    rows: rows({ barren: true, catching: true }, {}),
    mutations: [inMutation([sendCall("send", 0, "GROW")], { catching: true })],
  }),
  ignoreRefused: scenario({
    name: "an ignore link refused, and the rollback link after it stands",
    enters: ["an ignore link refused"],
    rows: rows({}, { shut: true }, {}),
    links: [link(0, "GO", "HOP_I", [1, 2]), link(0, "GO", "SPROUT", [2])],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  ignoreGuard: scenario({
    name: "an ignore link whose receiver's guard says no",
    enters: ["an ignore link refused"],
    rows: rows({}, {}),
    caps: [{ row: 1, event: "HOP_I", cap: 0 }],
    links: [link(0, "GO", "HOP_I", [1])],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  ignoreBelow: scenario({
    name: "an ignore branch refused by a rollback link below its receiver",
    enters: ["an ignore branch refused below its receiver"],
    rows: rows({}, {}, { shut: true }),
    links: [link(0, "GO", "HOP_I", [1]), link(1, "HOP_I", "HOP_R", [0, 2])],
    mutations: [inMutation([sendCall("trySend", 0, "GO")])],
  }),
  ignoreCreate: scenario({
    name: "an ignore branch whose create is refused",
    enters: ["an ignore branch's create refused"],
    rows: rows({}, { barren: true }),
    links: [link(0, "GO", "HOP_I", [1]), link(1, "HOP_I", "SPROUT", [1])],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  ownRow: scenario({ name: "a link back to the sender's own row", enters: ["a link to its own row", "links moved the sender's row"], links: [link(0, "GO", "HOP_R", [0])], mutations: [inMutation([sendCall("send", 0, "GO")])] }),
  secondSeesFirst: scenario({
    name: "the second link to a row sees what the first did",
    enters: ["a second link to a row sees the first"],
    caps: [{ row: 1, event: "HOP_I", cap: 1 }],
    links: [link(0, "GO", "HOP_R", [1]), link(0, "GO", "HOP_I", [1])],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  creates: scenario({
    name: "an effect creates on the shared table, a create through tag, and a server event",
    enters: ["a create on a table two machines share", "a create through the row's other machine", "a server event"],
    mutations: [inMutation([sendCall("send", 0, "GROW"), createCall("create", "tag")]), inMutation([sendCall("trySend", 1, "POKE")], { internal: true })],
  }),
  senders: scenario({
    name: "history names the server, each linking row, and an ignored refusal",
    enters: ["a server event", "an ignore link refused"],
    rows: rows({}, {}, { shut: true }),
    links: [link(0, "POKE", "HOP_R", [1]), link(0, "POKE", "MARK", [0]), link(0, "POKE", "HOP_I", [2, 1])],
    mutations: [inMutation([sendCall("send", 0, "POKE")], { internal: true })],
  }),
  deep4: scenario({
    name: "links 4 deep",
    enters: ["links 4 deep"],
    links: [link(0, "GO", "HOP_R", [1]), link(1, "HOP_R", "HOP_R", [2]), link(2, "HOP_R", "HOP_I", [3]), link(3, "HOP_I", "HOP_R", [0])],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  deep5: scenario({
    name: "links 5 deep, through an ignore link",
    enters: ["failed: LINK_DEPTH"],
    links: [link(0, "GO", "HOP_R", [1]), link(1, "HOP_R", "HOP_R", [2]), link(2, "HOP_R", "HOP_I", [3]), link(3, "HOP_I", "HOP_R", [0]), link(0, "HOP_R", "HOP_I", [1])],
    mutations: [inMutation([sendCall("trySend", 0, "GO")])],
  }),
  links100: scenario({ name: "100 links", enters: ["100 links"], tail: false, links: [link(0, "GO", "HOP_R", times(100, 1))], mutations: [inMutation([sendCall("send", 0, "GO")])] }),
  links101: scenario({ name: "101 links", enters: ["failed: LINK_BUDGET"], tail: false, links: [link(0, "GO", "HOP_R", times(101, 1))], mutations: [inMutation([sendCall("send", 0, "GO")])] }),
  refusedSpent: scenario({
    name: "a refused ignore branch's links count",
    enters: ["a refused branch's links counted", "failed: LINK_BUDGET"],
    tail: false,
    rows: rows({}, {}, {}, { shut: true }),
    links: [link(0, "GO", "HOP_I", [1, 1]), link(1, "HOP_I", "HOP_R", [...times(60, 2), 3])],
    mutations: [inMutation([sendCall("trySend", 0, "GO")])],
  }),
  refusedThenRollback: scenario({
    name: "a refused ignore branch's links count against a rollback link after it",
    enters: ["a refused branch's links counted", "failed: LINK_BUDGET"],
    tail: false,
    rows: rows({}, {}, {}, { shut: true }),
    links: [link(0, "GO", "HOP_I", [1]), link(1, "HOP_I", "HOP_R", [...times(90, 2), 3]), link(0, "GO", "SPROUT", times(9, 2))],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  keptSpent: scenario({
    name: "an accepted ignore branch's links count",
    enters: ["an accepted ignore branch's links counted", "failed: LINK_BUDGET"],
    tail: false,
    rows: rows({}, {}, {}, {}),
    links: [link(0, "GO", "HOP_I", [1, 3]), link(1, "HOP_I", "HOP_R", times(99, 2))],
    mutations: [inMutation([sendCall("send", 0, "GO")])],
  }),
  createsFree: scenario({
    name: "100 links and a create",
    enters: ["100 links and a create", "a create on a table two machines share"],
    tail: false,
    links: [link(0, "GROW", "HOP_R", times(100, 1))],
    mutations: [inMutation([sendCall("send", 0, "GROW")])],
  }),
};

// ------------------------------------------------------------------ The laws

const corrupt = (checkpoint: string, change: (value: Loose) => unknown) => (trace: ReadonlyArray<Observation>) =>
  trace.map((item) => (item.checkpoint === checkpoint ? { ...item, value: change(clone(item.value) as Loose) } : item));
type Common = Pick<Parameters<typeof oracleProperty<History, Expected, Plan>>[0], "resolve" | "model" | "driver" | "reached" | "timeout">;
const common: Common = { resolve, model, driver, reached: (_plan, _trace, expected) => expected.reach, timeout: 600_000 };
// A property's declared states: its law's, and whatever its constructed histories enter on the way.
const histories = (needed: State[], constructed: ReturnType<typeof scenario>[]) => {
  const states = [...new Set([...needed, ...constructed.flatMap((each) => each.enters)])];
  return { arbitrary: historyArb, states, measured: REACH.filter((state) => !states.includes(state)), runs: 25, fixedSeeds: [20261208], bases: 1, constructed };
};

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "sends-refusal-saves-nothing",
  owns: [
    "src/client/machine.ts#send",
    "src/client/machine.ts#trySend",
    "src/client/machine.ts#create",
    "src/client/machine.ts#tryCreate",
    "src/client/machine.ts#apply",
    "src/client/machine.ts#admit",
    "src/client/machine.ts#begin",
    "src/client/machine.ts#born",
    "src/client/machine.ts#deliverEvent",
    "src/client/machine.ts#builder",
  ],
  law: {
    statement:
      "For every send or create refused by its role check (NOT_ALLOWED), its state (NOT_ACCEPTED) or a guard (GUARD_BLOCKED), every app table and the component's history stay as they were: send and create throw ConvexError({ code, message, reasons }), trySend and tryCreate return { status: 'rejected', code, reasons }, with the same code and reasons, the role's or the guard's sentence.",
    authority: "README.md \"The pieces\", Refusals; \"The pieces\", Events by who sends them (the role check runs before any guard).",
    limits:
      "NOT_ACCEPTED's reasons and the message are checked only as strings. Which of the role check and the state answers first is open: either is accepted. Histories use the catalog's builders only. NOT_FOUND, INVALID_EVENT, INTERNAL_ONLY and the other errors thrown before writing are not generated.",
  },
  histories: histories(
    ["refused: NOT_ALLOWED", "refused: NOT_ACCEPTED", "refused: GUARD_BLOCKED", "refused: NOT_ALLOWED or NOT_ACCEPTED", "a refusal thrown", "a refusal returned", "a refusal caught", "a create refused"],
    [SCENARIOS.deniedSend, SCENARIOS.shutTrySend, SCENARIOS.guardCaught, SCENARIOS.createRefused, SCENARIOS.roleAndState],
  ),
  check: check("refusal"),
  calibrations: [
    {
      name: "a refusal returned with another code",
      law: LAW.refusal,
      history: { constructed: SCENARIOS.shutTrySend.name },
      corrupt: corrupt("mutation 0", (value) => ({ ...value, calls: [{ value: { status: "rejected", code: "GUARD_BLOCKED", reasons: [WHY.ready] } }] })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "sends-rollback-is-all-or-nothing",
  owns: [
    "src/client/machine.ts#send",
    "src/client/machine.ts#trySend",
    "src/client/machine.ts#create",
    "src/client/machine.ts#tryCreate",
    "src/client/machine.ts#apply",
    "src/client/machine.ts#admit",
    "src/client/machine.ts#begin",
    "src/client/machine.ts#born",
    "src/client/machine.ts#deliverEvent",
    "src/client/machine.ts#builder",
  ],
  law: {
    statement:
      "For every step where a rollback link anywhere below it, or a create its effect made, is refused, nothing it did is saved (rows, effect writes, created rows, history): the call throws LINK_REFUSED, a trySend too, and the mutation fails even when its handler catches it.",
    authority: "README.md \"The pieces\", Links (\"`rollback` means both steps happen or neither does\"); decision by Mike Cann (GitHub mikecann), 2026-12-08: a refused rollback link below a trySend or tryCreate throws LINK_REFUSED and fails the mutation even when caught, through the catalog's builders.",
    limits:
      "Histories use the catalog's builders only: through Convex's own builders a caught failure half-saves, which is not judged here. When a catching handler meets two failures, either code is accepted. A refused create is read as a refusal below the step, by the tree rule the laws share.",
  },
  histories: histories(
    ["failed: LINK_REFUSED", "a refusal below a trySend", "a refusal below, caught by the handler", "a refused create the effect caught"],
    [SCENARIOS.rollbackRefused, SCENARIOS.rollbackUnderTry, SCENARIOS.createCaught],
  ),
  check: check("rollback"),
  calibrations: [
    {
      name: "a refused rollback link that half-saved",
      law: LAW.rollback,
      history: { constructed: SCENARIOS.rollbackUnderTry.name },
      corrupt: corrupt("mutation 0", () => ({ committed: true, calls: [{ value: { status: "done", from: "open", to: "held", created: {} } }] })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "sends-ignore-keeps-the-senders-step",
  owns: [
    "src/client/machine.ts#send",
    "src/client/machine.ts#trySend",
    "src/client/machine.ts#apply",
    "src/client/machine.ts#deliverEvent",
    "src/client/machine.ts#builder",
  ],
  law: {
    statement:
      "For every ignore link whose receiver refuses, directly or through a rollback link or create below it, that receiver's branch writes are undone, the sender's step and its other links stand, and the sender's history gets one 'ignored' fact naming each refusal, in link order.",
    authority: "README.md \"The pieces\", Links (\"`ignore` means a refusal over there doesn't undo this step, and history records why\") and deliverEvent.",
    limits:
      "An 'ignored' reason is checked for the receiver row and the event it names, not its wording. The fact's from and to are read as the step's own (README FAQ, \"What does history keep?\").",
  },
  histories: histories(["an ignore link refused", "an ignore branch refused below its receiver", "an ignore branch's create refused"], [SCENARIOS.ignoreRefused, SCENARIOS.ignoreGuard, SCENARIOS.ignoreBelow, SCENARIOS.ignoreCreate]),
  check: check("ignore"),
  calibrations: [
    {
      name: "the sender's step undone with its refused branch",
      law: LAW.ignore,
      history: { constructed: SCENARIOS.ignoreRefused.name },
      corrupt: corrupt("world 0", (world) => ({ ...world, rows: (world.rows as Row[]).map((each) => (each.name === "r0" ? { ...each, cell: { kind: "open", n: 0 } } : each)) })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "sends-accepted-step-ends-where-the-rules-say",
  owns: [
    "src/client/machine.ts#send",
    "src/client/machine.ts#trySend",
    "src/client/machine.ts#create",
    "src/client/machine.ts#tryCreate",
    "src/client/machine.ts#apply",
    "src/client/machine.ts#admit",
    "src/client/machine.ts#begin",
    "src/client/machine.ts#born",
    "src/client/machine.ts#deliverEvent",
    "src/client/machine.ts#builder",
  ],
  law: {
    statement:
      "For every accepted step, every row's state matches the rules; its links run in declared order and each sees what earlier ones did; the result's from, to and created are right, with to where the sender's row is after its links; and within the limits it never throws.",
    authority: "README.md \"The pieces\" (Events, Effects, A row is born by an event, Links) and API (create, send, tryCreate, trySend results).",
    limits: "Notes are compared as a set, so the order of the app's own writes is judged only through what each step's note says it saw. Sends go only to rows the setup made.",
  },
  histories: histories(
    ["a link to its own row", "links moved the sender's row", "a second link to a row sees the first", "a create on a table two machines share", "a create through the row's other machine", "a server event"],
    [SCENARIOS.ownRow, SCENARIOS.secondSeesFirst, SCENARIOS.creates],
  ),
  check: check("accepted"),
  calibrations: [
    {
      name: "to is where the step went, not where its links left the row",
      law: LAW.accepted,
      history: { constructed: SCENARIOS.ownRow.name },
      corrupt: corrupt("mutation 0", (value) => ({ ...value, calls: [{ value: { from: "open", to: "held", created: {} } }] })),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "sends-history-has-one-fact-per-saved-step",
  owns: [
    "src/client/machine.ts#send",
    "src/client/machine.ts#trySend",
    "src/client/machine.ts#create",
    "src/client/machine.ts#tryCreate",
    "src/client/machine.ts#apply",
    "src/client/machine.ts#born",
    "src/client/machine.ts#deliverEvent",
  ],
  law: {
    statement: "For every saved step, the row's history has one fact, in order, naming who sent it: a role, server, or machine:id for a link or for a row an effect created.",
    authority: "README.md \"The pieces\", History; FAQ \"What does history keep?\".",
    limits: "Timers are another oracle's, so `timer` is never a sender here. The fact's time is not compared. A created row's sender read as its creator, machine:id.",
  },
  histories: histories(["a server event", "an ignore link refused"], [SCENARIOS.senders]),
  check: check("history"),
  calibrations: [
    {
      name: "the ignored fact left out",
      law: LAW.history,
      history: { constructed: SCENARIOS.senders.name },
      corrupt: corrupt("world 0", (world) => {
        const history = world.history as Record<string, Fact[]>;
        return { ...world, history: { ...history, "cell r0": history["cell r0"].filter((item) => item.kind !== "ignored") } };
      }),
    },
  ],
});

oracleProperty<History, Expected, Plan>({
  ...common,
  id: "sends-limits-hold-whatever-the-policy",
  owns: [
    "src/client/machine.ts#send",
    "src/client/machine.ts#trySend",
    "src/client/machine.ts#apply",
    "src/client/machine.ts#deliverEvent",
    "src/client/machine.ts#builder",
  ],
  law: {
    statement:
      "For every call, whatever its links' policy, a link more than 4 deep fails LINK_DEPTH and more than 100 links in it fail LINK_BUDGET, an ignore branch's links counting whether it was refused or not, and nothing is saved; the rows an effect creates don't count.",
    authority: "README.md \"The pieces\", Links; Patterns, A wide fan-out; FAQ \"Are there limits?\".",
    limits: "When one link is both too deep and over the budget, either code is accepted.",
  },
  histories: histories(
    ["links 4 deep", "failed: LINK_DEPTH", "100 links", "failed: LINK_BUDGET", "a refused branch's links counted", "an accepted ignore branch's links counted", "100 links and a create"],
    [SCENARIOS.deep4, SCENARIOS.deep5, SCENARIOS.links100, SCENARIOS.links101, SCENARIOS.refusedSpent, SCENARIOS.refusedThenRollback, SCENARIOS.keptSpent, SCENARIOS.createsFree],
  ),
  check: check("limits"),
  calibrations: [
    {
      name: "the 101st link failing as too deep",
      law: LAW.limits,
      history: { constructed: SCENARIOS.links101.name },
      corrupt: corrupt("mutation 0", () => ({ committed: false, error: { code: "LINK_DEPTH", message: "" } })),
    },
  ],
});
