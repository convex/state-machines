import { componentsGeneric, defineSchema, defineTable, makeFunctionReference } from "convex/server";
import { v, type GenericId } from "convex/values";
import type { ComponentApi } from "../../component/_generated/component.js";
import { defineMachine, defineMachines } from "../machine.js";

// A worker gets the attempt number as its operation key. The deadline
// closes the request if no worker completes it.
export const schema = defineSchema({
  requests: defineTable({
    name: v.string(),
    writes: v.number(),
    state: v.union(
      v.object({ kind: v.literal("waiting"), attempt: v.number(), dueAt: v.number() }),
      v.object({ kind: v.literal("closed") }),
    ),
  }).index("by_state_dueAt", ["state.kind", "state.dueAt"]),
  ledger: defineTable({ note: v.string() }),
});

export const probe = {
  targets: (_name: string): GenericId<"requests">[] => [],
  call: (_note: string) => {},
};
const enqueue = makeFunctionReference<"mutation", { note: string }, null>("fixtures/oracle.jobs.fixture:enqueueWork");
const forward = [{ machine: "request", event: "FORWARD", onRefused: "rollback" }] as const;
export const request = defineMachine(schema, {
  name: "request",
  table: "requests",
  callers: { user: "" },
  events: {
    user: { OPEN: { dueAt: v.number() }, RETRY: {}, COPY: {} },
    server: { COMPLETE: { attempt: v.number() } },
    request: { FORWARD: {} },
  },
  guards: { current: "Wrong attempt." },
  states: {
    start: { on: { OPEN: { to: "waiting", effect: "open", job: ["enqueue", "audit"] } } },
    waiting: {
      timers: { EXPIRE: { at: "dueAt" } },
      on: {
        RETRY: { effect: "retry", job: "enqueue", sends: forward },
        COPY: { effect: "retry", job: "enqueue", sends: [{ machine: "request", event: "FORWARD", onRefused: "ignore" }] },
        FORWARD: { effect: "retry", job: "enqueue", sends: forward },
        COMPLETE: { guard: "current", to: "closed", job: "audit" },
        EXPIRE: { to: "closed", job: "audit" },
      },
    },
    closed: {},
  },
}, {
  callers: { user: () => true },
  guards: { current: (_ctx, { state, event }) => state.attempt === event.attempt },
  effects: {
    open: async (_ctx, { event }) => ({ kind: "waiting", attempt: 1, dueAt: event.dueAt }),
    retry: async (_ctx, { state }) => ({ ...state, attempt: state.attempt + 1 }),
  },
  links: { "request.FORWARD": ({ row }) => probe.targets(row.name) },
  jobs: {
    enqueue: async (ctx, { id, row, event, state, next, from }) => {
      const rows = await ctx.db.query("requests").collect();
      const origin = from && rows.find(r => r._id === from.id)?.name;
      const attempts = rows.map(r => r.state.kind === "closed" ? "-" : r.state.attempt).join("");
      const note = [row.name, event.type, state?.attempt, next.attempt, origin, attempts, row.writes].join("/");
      await ctx.runMutation(enqueue, { note });
      await ctx.db.patch("requests", id, { writes: row.writes + 1 });
      probe.call(note);
    },
    audit: async (ctx, { id, row, event, state, next }) => {
      const stored = await ctx.db.get("requests", id);
      const note = [row.name, event.type, state?.attempt, next.kind, row.state.kind, row.writes, stored?.writes].join("/");
      await ctx.runMutation(enqueue, { note });
      probe.call(note);
    },
  },
});

const ref = (name: string) => makeFunctionReference(`fixtures/oracle.jobs.fixture:${name}`) as never;
export const machines = defineMachines(schema, [request], {
  component: (componentsGeneric() as unknown as { stateMachines: ComponentApi }).stateMachines,
  functions: { deliverEvent: ref("deliverEvent"), findDueTimers: ref("findDueTimers"), deliverDueTimers: ref("deliverDueTimers") },
});
export const { deliverEvent, findDueTimers, deliverDueTimers } = machines.defineFunctions();
export const enqueueWork = machines.internalMutation({
  args: { note: v.string() },
  handler: async (ctx, { note }) => {
    await ctx.db.insert("ledger", { note });
  },
});
