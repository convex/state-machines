import { defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric, type FunctionReference } from "convex/server";
import { v } from "convex/values";
import { expect, test } from "vitest";
import { defineMachine, defineMachines, machineTimers } from "@convex-dev/state-machines";
import { components } from "./_generated/api";
import { probeSchema } from "./timerProbe.fixture";

// What defineMachine and defineMachines refuse when they load. The types
// refuse most of these first; plain JavaScript, or a cast, gets past them.

// Cast only at this plain-JavaScript boundary to exercise runtime diagnostics.
const unchecked = defineMachine as unknown as (schema: unknown, rules: unknown, code: unknown) => unknown;

test("definition checks require refusal policies and prohibit links or creates at birth", () => {
  const rules = {
    name: "bad",
    table: "counters",
    events: { server: { CREATE: {}, SEND: {} } },
    states: {
      start: { on: { CREATE: { to: "running", effect: "start" } } },
      running: { on: { SEND: { sends: [{ machine: "other", event: "PING" }] } } },
      done: {},
    },
  };
  const implementation = { effects: { start: async () => ({ kind: "running", ticks: 0 }) }, links: { "other.PING": () => [] } };
  expect(() => unchecked(probeSchema, rules, implementation)).toThrow("onRefused");
  for (const addition of [{ sends: [{ machine: "other", event: "PING", onRefused: "ignore" }] }, { creates: { machine: "other", event: "CREATE" } }])
    expect(() =>
      unchecked(
        probeSchema,
        {
          ...rules,
          states: { ...rules.states, start: { on: { CREATE: { to: "running", effect: "start", ...addition } } } },
        },
        implementation,
      ),
    ).toThrow(/can't send|can't create/);
});

test("definitions refuse self re-entry, machine payloads, empty on or transition lists and invalid after delays", () => {
  const rules = {
    name: "probe",
    table: "counters",
    events: { server: { CREATE: {}, KEEP: {} } },
    states: {
      start: { on: { CREATE: { to: "running", effect: "start" } } },
      running: { on: { KEEP: {} } },
      done: {},
    },
  };
  const code = { effects: { start: async () => ({ kind: "running", ticks: 0 }) } };
  expect(() =>
    unchecked(probeSchema, { ...rules, states: { ...rules.states, running: { on: { KEEP: { to: "running", effect: "start" } } } } }, code),
  ).toThrow("own state");
  expect(() =>
    unchecked(probeSchema, { ...rules, events: { server: { CREATE: {} }, other: { KEEP: { reason: { kind: "string" } } } } }, code),
  ).toThrow("no payload");
  expect(() => unchecked(probeSchema, { ...rules, states: { ...rules.states, done: { on: {} } } }, code)).toThrow("on: {}");
  expect(() => unchecked(probeSchema, { ...rules, states: { ...rules.states, running: { on: { KEEP: [] } } } }, code)).toThrow("empty");
  for (const after of [0, -1, Infinity, NaN])
    expect(() =>
      unchecked(probeSchema, { ...rules, states: { ...rules.states, running: { timers: { TICK: { after } }, on: { KEEP: {}, TICK: {} } } } }, code),
    ).toThrow("finite and above 0");
});

test("the catalog accepts rollback below an isolated timer receiver", () => {
  const state = v.union(v.object({ kind: v.literal("running") }), v.object({ kind: v.literal("done") }));
  const schema = defineSchema({ sources: defineTable({ state, stateTimers: machineTimers }), receivers: defineTable({ state }) });
  const source = defineMachine(
    schema,
    {
      name: "source",
      table: "sources",
      events: { server: { CREATE: {} }, receiver: { BACK: {} } },
      states: {
        start: { on: { CREATE: { to: "running" } } },
        running: {
          timers: { TICK: { after: 1_000 } },
          on: {
            TICK: { sends: [{ machine: "receiver", event: "HOP", onRefused: "ignore" }] },
            BACK: {},
          },
        },
        done: {},
      },
    },
    { links: { "receiver.HOP": () => [] } },
  );
  const receiver = defineMachine(
    schema,
    {
      name: "receiver",
      table: "receivers",
      events: { server: { CREATE: {} }, source: { HOP: {} } },
      states: {
        start: { on: { CREATE: { to: "running" } } },
        running: { on: { HOP: { sends: [{ machine: "source", event: "BACK", onRefused: "rollback" }] } } },
        done: {},
      },
    },
    { links: { "source.BACK": () => [] } },
  );
  const deliver = makeFunctionReference<"mutation">("timerProbe.fixture:fire") as unknown as FunctionReference<"mutation", "internal">;
  const builders = { mutation: mutationGeneric, internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric, deliver, component: components.stateMachines };
  expect(() => defineMachines(schema, [source, receiver], builders)).not.toThrow();
});
