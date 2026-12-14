/**
 * This oracle checks what defineMachine and defineMachines accept at load
 * time. It owns the parts of check and linkProblems in machine.ts that
 * resolve names, check a link's destination and check timer transitions.
 *
 * ```ts
 * defineMachine(schema, rules, { callers: {} }) // → rejects a missing caller, even one called "constructor"
 * defineMachines(schema, [order, job]) // → rejects sends to an event job only takes at start
 * defineMachine(schema, rules, code) // → rejects two creates for job.OPEN in one transition
 *                                    // → rejects an at-only timer that stays without an effect
 * ```
 *
 * A job may take OPEN when it starts. Can an order send OPEN to a job?
 * Only if some state of an existing job also takes OPEN. A create needs
 * the opposite half of that distinction. One declaration covers any
 * number of rows the effect creates with that machine and event.
 *
 * The README's "The pieces" and API describe names supplied by the app,
 * links to existing rows, births and the later deadline a timer must leave.
 * For every name, the app must supply its own declaration and code. For
 * every send, the receiver needs a non-start transition. For every create,
 * the machine/event pair must be unique within the step. For every timer
 * choice that stays, either the library re-arms it or an effect must do so.
 *
 * Each plan changes one part of an otherwise complete definition. We compare
 * acceptance and the name in a definition error. Unrelated exceptions fail
 * the check. The small name and timer domains are enumerated. Create lists
 * vary in length and order. No code runs after loading, so an effect that
 * returns the wrong deadline belongs to the delivery oracle.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { defineSchema, defineTable, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import fc from "fast-check";
import { defineMachine, defineMachines } from "./machine.js";

const state = v.union(v.object({ kind: v.literal("live") }), v.object({ kind: v.literal("done") }));
const schema = defineSchema({ jobs: defineTable({ state }) });
const base = { name: "job", table: "jobs", history: false, events: { server: { OPEN: {}, CLOSE: {} } } };
const start = { on: { OPEN: { to: "live" } } };
const accept = () => true;
const finish = async () => ({ kind: "done" });

// A thrown TypeError, for example, is not a definition error. No particular
// wording or ordering of diagnostics is required.
type Observe = (checkpoint: string, value: unknown) => void;
function observeDefinition(observe: Observe, name: string, load: () => unknown) {
  try {
    load();
    observe("load", true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    observe("load", /^defineMachine(s:|\()/.test(message) && message.includes(name) ? false : message);
  }
}
const checkLoad = (law: string) => (_plan: unknown, trace: readonly Observation[], expected: boolean) =>
  differs("load", law, trace[0]?.value, expected) ?? pass;
const acceptInvalid = (law: string) => ({
  name: "an invalid definition loaded",
  history: { enumerated: 0 },
  law,
  corrupt: () => [{ checkpoint: "load", value: true }],
});

const names = ["constructor", "toString", "valueOf", "hasOwnProperty", "ordinary"];
const slots = ["caller", "role events", "guard", "guard declaration", "guard list", "effect", "state", "sender"] as const;
type Binding = { name: string; slot: typeof slots[number]; supplied: boolean; nullGroup?: boolean };
const bindings: Binding[] = names.flatMap(name => slots.flatMap(slot => [false, true].map(supplied => ({ name, slot, supplied }))));
for (const name of names)
  for (const slot of ["caller", "guard", "effect"] as const)
    bindings.push({ name, slot, supplied: false, nullGroup: true });

// Pass plain JS shapes at the public boundary so a type error can't mask
// a missing runtime check. Supplying the same name is the positive control.
function loadBinding({ name, slot, supplied, nullGroup }: Binding) {
  const entry = (value: unknown) => supplied ? { [name]: value } : nullGroup ? null : {};
  const role = slot === "caller" || slot === "sender" || slot === "role events";
  const guarded = slot === "guard" || slot === "guard declaration" || slot === "guard list";
  const to = slot === "state" ? name : "done";
  const tables = defineSchema({ jobs: defineTable({ state: v.union(v.object({ kind: v.literal("live") }), v.object({ kind: v.literal(to) })) }) });
  const rules = {
    ...base,
    callers: role && (slot !== "sender" || supplied) ? { [name]: "Denied" } : {},
    events: { [role && (slot !== "role events" || supplied) ? name : "server"]: { OPEN: {}, CLOSE: {} } },
    guards: slot === "guard list" && !supplied ? undefined : slot === "guard declaration" ? entry("Busy") : guarded ? { [name]: "Busy" } : {},
    states: {
      start,
      live: { on: { CLOSE: { to, ...(guarded && { guard: name }), ...(slot === "effect" && { effect: name }) } } },
      ...(slot === "state" ? entry({}) : { done: {} }),
    },
  };
  const code = { callers: slot === "role events" ? { [name]: accept } : entry(accept), guards: guarded && slot !== "guard" ? { [name]: accept } : entry(accept), effects: entry(finish) };
  const job = defineMachine(tables, rules as never, code as never);
  return defineMachines(tables, [job] as never);
}

oracleProperty<Binding, boolean>({
  id: "definitions-require-app-bindings",
  owns: ["src/client/machine.ts#check", "src/client/machine.ts#linkProblems"],
  law: {
    statement: "For every referenced role, guard, effect, state or sender, only a binding supplied by the app counts, even for an Object.prototype name.",
    authority: "README.md API, rules and implementations. Each state has rules and each event has a sender.",
    limits: "Plain objects with a missing or supplied key, or a null implementation group. Functions are not called.",
  },
  histories: { enumerated: bindings, states: [...slots] },
  label: p => [p.slot, p.name, p.supplied ? "present" : p.nullGroup ? "null group" : "missing"].join(" "),
  reached: p => [p.slot],
  model: p => p.supplied,
  driver: (p, observe) => observeDefinition(observe, p.name, () => loadBinding(p)),
  check: checkLoad("app bindings"),
  calibrations: [acceptInvalid("app bindings")],
});

type Destination = { resolver: boolean | null; atBirth: boolean; existing: boolean; policy: "rollback" | "ignore" };
function loadSend({ atBirth, existing, policy, resolver }: Destination) {
  const tables = defineSchema({ orders: defineTable({ state }), jobs: defineTable({ state }) });
  const job = defineMachine(tables, {
    ...base, events: { ...base.events, order: { ASK: {} } },
    states: {
      start: { on: { ...start.on, ...(atBirth && { ASK: { to: "live" } }) } },
      live: { on: { CLOSE: { to: "done" }, ...(existing && { ASK: {} }) } }, done: {},
    },
  } as never, {} as never);
  const sends = [{ machine: "job", event: "ASK", onRefused: policy }];
  const order = defineMachine(tables, {
    ...base, name: "order", table: "orders", states: { start, live: { on: { CLOSE: { sends } } }, done: {} },
  } as never, { links: resolver ? { "job.ASK": () => [] } : resolver === null ? null : {} } as never);
  const ref = makeFunctionReference("machines:deliverEvent");
  return defineMachines(tables, [order, job] as never, { functions: { deliverEvent: ref, findDueTimers: ref, deliverDueTimers: ref } } as never);
}

oracleProperty<Destination, boolean>({
  id: "definitions-send-to-existing-rows",
  owns: ["src/client/machine.ts#linkProblems", "src/client/machine.ts#check"],
  law: {
    statement: "For every send, the sender must supply a link resolver and an existing state must take the event from its sender, whether or not start also takes it.",
    authority: "README.md Links and API, sends target an existing row by ID.",
    limits: "One link with the right sender. Actual row state and guard results are runtime decisions.",
  },
  histories: {
    enumerated: (["rollback", "ignore"] as const).flatMap((policy): Destination[] => [
      ...[true, false].flatMap(atBirth => [false, true].map(existing => ({ policy, atBirth, existing, resolver: true }))),
      { policy, atBirth: false, existing: true, resolver: false },
      { policy, atBirth: false, existing: true, resolver: null },
    ]),
    states: ["birth only", "both", "existing only", "neither"],
  },
  reached: p => [p.atBirth ? (p.existing ? "both" : "birth only") : (p.existing ? "existing only" : "neither")],
  label: p => JSON.stringify(p),
  model: p => p.existing && p.resolver === true,
  driver: (p, observe) => observeDefinition(observe, "ASK", () => loadSend(p)),
  check: checkLoad("existing receiver"),
  calibrations: [acceptInvalid("existing receiver")],
});

type Creation = { machine: string | undefined; event: string | undefined };
const first = { machine: "job", event: "OPEN" };
const other = { machine: "order", event: "OPEN" };
const unique = [first, other, { machine: "job", event: "BEGIN" }];
// Each pair grants the effect permission to create one or more rows.
// Distinct pairs can share either half. Check before catalog resolution.
oracleProperty<Creation[], boolean>({
  id: "definitions-create-once-per-pair",
  owns: ["src/client/machine.ts#check"],
  law: {
    statement: "For every transition, each creates entry names a machine and birth event, and that pair can occur only once.",
    authority: "README.md API and Transition.creates in machine.ts, one or more rows per declaration.",
    limits: "One transition, up to eight declarations. Resolving the targets belongs to defineMachines.",
  },
  histories: {
    arbitrary: fc.array(fc.record({ machine: fc.constantFrom("job", "order", "bill", undefined), event: fc.constantFrom("OPEN", "BEGIN", "NEW", undefined) }), { maxLength: 8 }),
    runs: 100, fixedSeeds: [20261214], bases: 1, states: ["duplicate", "distinct", "incomplete"],
    constructed: [
      { name: "separated duplicate", enters: ["duplicate"], build: () => [...unique, { ...first }] },
      { name: "no machine", enters: ["incomplete"], build: () => [{ machine: undefined, event: "OPEN" }] },
      { name: "no event", enters: ["incomplete"], build: () => [{ machine: "job", event: undefined }] },
      { name: "shared halves", enters: ["distinct"], build: () => unique },
    ],
  },
  reached: (pairs, _trace, valid) => [valid ? "distinct" : pairs.some(p => !p.machine || !p.event) ? "incomplete" : "duplicate"],
  model: pairs => pairs.every(p => p.machine !== undefined && p.event !== undefined) && new Set(pairs.map(({ machine, event }) => JSON.stringify([machine, event]))).size === pairs.length,
  driver: (creates, observe) => observeDefinition(observe, "CLOSE", () => defineMachine(schema, {
    ...base, states: { start, live: { on: { CLOSE: { to: "done", effect: "finish", creates } } }, done: {} },
  } as never, { effects: { finish } } as never)),
  check: checkLoad("unique creates"),
  calibrations: [{ ...acceptInvalid("unique creates"), history: { constructed: "separated duplicate" } }],
});

const timed = defineSchema({ jobs: defineTable({ state: v.union(v.object({ kind: v.literal("live"), dueAt: v.number() }), v.object({ kind: v.literal("done") })) }) });
type Timer = { automatic: boolean; stays: boolean; effect: boolean; guarded: boolean };
function loadTimer({ automatic, stays, effect, guarded }: Timer) {
  const timer = { at: "dueAt", ...(automatic && { after: 1_000 }) };
  const step = { ...(!stays && { to: "done" }), ...(effect && { effect: "move" }) };
  const DUE = guarded ? [{ ...step, guard: "ok" }, { to: "done" }] : step;
  return defineMachine(timed, {
    ...base, guards: { ok: "Busy" },
    states: {
      start: { on: { OPEN: { to: "live", effect: "begin" } } },
      live: { timers: { DUE: timer }, on: { DUE, CLOSE: { to: "done" } } }, done: {},
    },
  } as never, { guards: { ok: accept }, effects: { begin: () => ({ kind: "live", dueAt: 1 }), move: () => stays ? { kind: "live", dueAt: 2 } : finish() } } as never);
}
const flags = [false, true];
oracleProperty<Timer, boolean>({
  id: "definitions-staying-timers-can-rearm",
  owns: ["src/client/machine.ts#check"],
  law: {
    statement: "For every timer transition that stays, the library must own the deadline or the transition must have an effect.",
    authority: "README.md Timers, a timer's own transition that stays must leave a later deadline.",
    limits: "At-only or one second after, with a single transition or a guarded choice and fallback.",
  },
  histories: {
    enumerated: flags.flatMap(automatic => [true, false].flatMap(stays => flags.flatMap(effect => flags.map(guarded => ({ automatic, stays, effect, guarded }))))),
    states: ["automatic", "leaves", "manual", "stuck"],
  },
  label: p => JSON.stringify(p),
  reached: p => [p.automatic ? "automatic" : !p.stays ? "leaves" : p.effect ? "manual" : "stuck"],
  model: p => p.automatic || !p.stays || p.effect,
  driver: (p, observe) => observeDefinition(observe, "DUE", () => loadTimer(p)),
  check: checkLoad("can rearm"),
  calibrations: [acceptInvalid("can rearm")],
});
