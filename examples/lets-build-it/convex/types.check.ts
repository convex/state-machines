import { defineSchema, defineTable, type Auth, type FunctionReference, type GenericDatabaseReader, type GenericQueryCtx } from "convex/server";
import { v, type Infer, type ObjectType } from "convex/values";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import type { MutationCtx as RawMutationCtx } from "./_generated/server";
import type { MutationCtx } from "./functions";
import { defineMachine, defineMachines, deliverEventArgs, type GuardCtx, type InternalCtx } from "@convex-dev/state-machines";
import { internal } from "./_generated/api";
import { machines } from "./machines";
// @ts-expect-error the library exports what an app uses, not its type machinery
import type { Validate } from "@convex-dev/state-machines";
import { project } from "./project";
import schema from "./schema";
import { version } from "./version";

// Compile-time checks only: `tsc --noEmit -p convex` type-checks this file
// and nothing runs it (two dots in the name, so Convex doesn't deploy it).
// Each @ts-expect-error must really be an error, or tsc fails.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;

// ------------------------------------------- States come from the schema

type ProjectKind = (typeof project)["~types"]["kind"];
assert<Equal<ProjectKind, "noApp" | "building" | "failed" | "ready" | "editing" | "deleted">>();
assert<Equal<Doc<"projects">["state"]["kind"], ProjectKind>>();
// Illegal combinations aren't representable: only ready and editing have `current`.
assert<Equal<Extract<Doc<"projects">["state"], { current: unknown }>["kind"], "ready" | "editing">>();
// A version's model is one of MODELS, from the one const: no cast, and no model the fallbacks don't know.
assert<Equal<Extract<Doc<"versions">["state"], { kind: "building" }>["model"], "primary" | "fallback" | "last-resort">>();
// @ts-expect-error a model that isn't in MODELS
export const unknownModel: Doc<"versions">["state"] = { kind: "building", model: "gpt", timeoutAt: 0 };

// An endpoint takes one role's events that a row takes. CREATE only makes a
// project, so it's in the start events' validator, not this one. What a
// version sends isn't in either.
assert<
  Equal<(typeof project)["events"]["owner"]["type"], { type: "BUILD" } | { type: "EDIT"; prompt: string } | { type: "RETRY" } | { type: "PROMOTE" } | { type: "DELETE" }>
>();
assert<Equal<(typeof project)["startEvents"]["owner"]["type"], { type: "CREATE" }>>();
assert<Equal<(typeof project)["startEvents"]["server"]["type"], { type: "IMPORT" }>>();
// The project's server sends no event to a project that exists, so there's no validator for one.
assert<Equal<keyof (typeof project)["events"], "owner">>();
assert<Equal<(typeof version)["events"]["server"]["type"], { type: "SUCCEEDED" } | { type: "FAILED"; error: string } | { type: "TRY_FALLBACK" }>>();
// The version has no roles: its events come from the server, its project and its timer.
assert<Equal<keyof (typeof version)["events"], "server">>();

// ------------------------------------------------ Who may send what

declare const ctx: MutationCtx; // the app's mutation (functions.ts)
declare const internalCtx: MutationCtx & InternalCtx; // the app's internalMutation, with the brand
declare const rawCtx: RawMutationCtx;
declare const projectId: Id<"projects">;
declare const versionId: Id<"versions">;
declare const accountId: Id<"accounts">;

export async function senders() {
  await project.send(ctx, projectId, { type: "BUILD" });
  await version.send(internalCtx, versionId, { type: "SUCCEEDED" });
  // @ts-expect-error SUCCEEDED is a server event: only the internalMutation's ctx sends it
  await version.send(ctx, versionId, { type: "SUCCEEDED" });
  // @ts-expect-error nor the raw builder's, which has no brand
  await version.send(rawCtx, versionId, { type: "FAILED", error: "no" });
  // @ts-expect-error a method pulled off the machine is the same method
  await (({ send }) => send(ctx, versionId, { type: "SUCCEEDED" }))(version);
  // @ts-expect-error CANCEL only comes from the project machine's links
  await version.send(internalCtx, versionId, { type: "CANCEL" });
  // @ts-expect-error a timer's event comes from its timer
  await version.send(internalCtx, versionId, { type: "TIMED_OUT" });
  // @ts-expect-error CREATE makes a project: an existing one doesn't take it
  await project.send(ctx, projectId, { type: "CREATE" });
  // @ts-expect-error a version's ID isn't a project's
  await project.send(ctx, versionId, { type: "BUILD" });
  // A step says what it created, typed by table.
  const result = await project.send(ctx, projectId, { type: "BUILD" });
  assert<Equal<typeof result.created, { projects?: Id<"projects">[]; versions?: Id<"versions">[] }>>();
  // The validators an endpoint's `returns` takes are the results' own types.
  assert<Equal<Infer<typeof project.results.send>, typeof result>>();
  const tried = await project.trySend(ctx, projectId, { type: "BUILD" });
  assert<Equal<Infer<typeof project.results.trySend>, typeof tried>>();
  assert<Equal<Infer<typeof project.results.inspect>, Awaited<ReturnType<typeof project.inspect>>>>();
  // @ts-expect-error the code behind the names isn't part of the machine
  void project.implementation;
  // Purge deletes rows, so it's internal code's.
  await project.purge(internalCtx, projectId, { force: true });
  // @ts-expect-error a public mutation's ctx can't purge
  await project.purge(ctx, projectId);
  // Nor run the operator's functions, or a delivery.
  // @ts-expect-error nor prune history
  await machines.pruneHistory(ctx, { before: 0 });
  // @ts-expect-error nor deliver a timer's or a link's event
  await machines.deliverEvent(ctx, { machine: "version", id: versionId, event: "TIMED_OUT" });
  // @ts-expect-error the catalog keeps the brand inside its internalMutation: nothing hands out what adds it
  void machines.internal;
}

// The delivery mutation is internal: a public one would let a client deliver timers' and links' events.
declare const publicDelivery: FunctionReference<"mutation", "public", ObjectType<typeof deliverEventArgs>, { status: "done"; reasons: string[]; budget: number }>;
// @ts-expect-error a public mutation can't be the delivery
defineMachines(schema, [], { functions: { ...internal.machines, deliverEvent: publicDelivery } });
// `functions` needs all three: at runtime `internal.machines` is a proxy, so a missing export only shows here.
const { deliverDueTimers: _, ...withoutTimerRun } = internal.machines;
// @ts-expect-error convex/machines.ts didn't export deliverDueTimers
defineMachines(schema, [], { functions: withoutTimerRun });
// Functions in another file, or under other names, are passed one by one.
defineMachines(schema, [], { functions: { deliverEvent: internal.machines.deliverEvent, findDueTimers: internal.machines.findDueTimers, deliverDueTimers: internal.machines.deliverDueTimers } });

// The internal query's ctx reads: it can watch listFailingTimers, but a step needs a mutation's ctx.
export const watchesTimers = machines.internalQuery({ args: {}, handler: async (ctx) => await machines.listFailingTimers(ctx) });
// Waking the timers' loop, after writing deadlines without the machines, and retrying failing timers are internal code's too.
export const wakesTimers = machines.internalMutation({ args: {}, handler: async (ctx) => await machines.wakeTimerLoop(ctx) });
export const retriesTimers = machines.internalMutation({ args: {}, handler: async (ctx) => await machines.retryFailingTimers(ctx, { machine: "version" }) });
export const cannotRunTimers = machines.mutation({
  args: {},
  handler: async (ctx) => {
    // @ts-expect-error a public mutation's ctx can't wake the timers' loop
    await machines.wakeTimerLoop(ctx);
    // @ts-expect-error nor list the failing timers
    await machines.listFailingTimers(ctx);
    // @ts-expect-error nor retry them
    await machines.retryFailingTimers(ctx, { machine: "version" });
  },
});
export const cannotStep = machines.internalQuery({
  args: { projectId: v.id("projects") },
  // @ts-expect-error a query can't send an event: a step writes
  handler: async (ctx, { projectId }) => await project.send(ctx, projectId, { type: "BUILD" }),
});

// A row is born by a start event, with its own fields: the machine picks the state.
export async function creates() {
  const result = await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "CREATE" });
  assert<Equal<typeof result.id, Id<"projects">>>();
  assert<Equal<Infer<typeof project.results.create>, typeof result>>();
  const tried = await project.tryCreate(ctx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "CREATE" });
  assert<Equal<Infer<typeof project.results.tryCreate>, typeof tried>>();
  await project.create(internalCtx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "IMPORT" });
  // @ts-expect-error IMPORT is the server's: a public mutation can't import
  await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "IMPORT" });
  // @ts-expect-error BUILD isn't how a project is born
  await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "BUILD" });
  // @ts-expect-error the state isn't the caller's to pick
  await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1, state: { kind: "noApp" } }, { type: "CREATE" });
  // @ts-expect-error a version is born only by its project's BUILD
  await version.create(internalCtx, { projectId, number: 1, purpose: "create", request: "x", cost: 9 }, { type: "BUILD" });
}

// ----------------------------------------- The code behind each name is typed

// The effect's `create` takes the machines its transition declares, born by
// the start event it declares. Its args are typed where the rules name it,
// read-only, and its ctx can't run another function. Named "project", so
// the version takes its BUILD; it's in no catalog.
export const effectCreates = defineMachine(
  schema,
  {
    name: "project",
    table: "projects",
    callers: { kid: "Only kids." },
    events: { kid: { MAKE: {}, BUILD: {} }, version: { BUILD_SUCCEEDED: {} } },
    states: {
      start: { on: { MAKE: { to: "noApp" } } },
      noApp: { on: { BUILD: { to: "building", effect: "build", creates: { machine: "version", event: "BUILD" } } } },
      building: { on: { BUILD_SUCCEEDED: { to: "ready", effect: "use" } } },
      failed: {},
      ready: {},
      editing: {},
      deleted: {},
    },
  },
  {
    // A role's check gets the row's ID, which create doesn't have yet, and its fields.
    callers: {
      kid: (guard, { id, row }) => {
        assert<Equal<typeof id, Id<"projects"> | undefined>>();
        assert<Equal<typeof row.accountId, Id<"accounts">>>();
        // Guards and callers read (db and runQuery) and see who's asking. Nothing that writes: no runMutation, no scheduler, no storage.
        assert<Equal<typeof guard, GuardCtx<DataModel>>>();
        assert<Equal<typeof guard, { db: GenericDatabaseReader<DataModel>; auth: Auth; runQuery: GenericQueryCtx<DataModel>["runQuery"] }>>();
        // @ts-expect-error a role's check can't run a mutation
        void guard.runMutation;
        // @ts-expect-error nor schedule work
        void guard.scheduler;
        // @ts-expect-error nor write
        void guard.db.insert;
        return true;
      },
    },
    effects: {
      build: async (ctx, { row, event, from, create }) => {
        assert<Equal<typeof from, undefined>>();
        assert<Equal<typeof event, Readonly<{ type: "BUILD" }>>>();
        // @ts-expect-error an effect can't run another function: it would run outside the step, and could step its row under it
        void ctx.runMutation;
        // @ts-expect-error its inputs are read-only: changing one would hide the change from the step
        row.name = "Renamed";
        const fields = { projectId: row._id, number: 1, purpose: "create", request: "x", cost: 9 } as const;
        await create(version, fields, { type: "BUILD" });
        // @ts-expect-error CANCEL isn't how a version is born, and it isn't declared
        await create(version, fields, { type: "CANCEL" });
        // @ts-expect-error BUILD doesn't declare it creates a project
        await create(project, { accountId: row.accountId, name: "x", nextNumber: 1 }, { type: "CREATE" });
        return { kind: "building", building: await create(version, fields, { type: "BUILD" }) };
      },
      // A link's event says which machine and row sent it.
      use: async (_ctx, { state, from }) => {
        assert<Equal<typeof from, { machine: "version"; id: string }>>();
        return { kind: "ready", current: state.building };
      },
    },
  },
);

// -------------------------------- Transitions must produce the next state

// A small machine on `versions.state`, to probe the rules.
const base = {
  name: "probe",
  table: "versions",
  events: { server: { MAKE: {}, DONE: {}, OOPS: { error: v.string() } }, project: { NUDGE: {} } },
} as const;
const start = { on: { MAKE: { to: "building", effect: "begin" } } } as const;
const ends = { ready: {}, failed: {}, timedOut: {}, cancelled: {} } as const;
const effects = {
  begin: async () => ({ kind: "building", model: "primary", timeoutAt: 1 }) as const,
  finish: async () => ({ kind: "ready", model: "primary", builtAt: 1 }) as const,
  refund: async () => ({ kind: "failed", model: "primary", error: "x", refunded: 9 }) as const,
};
// One transition shared by states, as a plain constant: `as const` keeps its
// literal types, so its effect is still required and typed for each state.
const giveUp = { OOPS: { to: "failed", effect: "refund" } } as const;
const probe = defineMachine(
  schema,
  {
    ...base,
    guards: { isGood: "It isn't good." },
    states: {
      start,
      building: {
        timers: { LATE: { at: "timeoutAt", after: 1_000 } },
        on: {
          // A guarded list type-checks, and each item is checked.
          DONE: [
            { to: "ready", guard: "isGood", effect: "finish" },
            { to: "failed", effect: "refund" },
          ],
          LATE: { to: "failed", effect: "refund", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "ignore" }] },
          ...giveUp,
        },
      },
      ...ends,
      ready: { on: { ...giveUp, NUDGE: {} } },
    },
  },
  {
    guards: { isGood: () => true },
    effects: {
      begin: async () => ({ kind: "building", model: "primary" }),
      finish: async (_ctx, { state, event, to }) => {
        // Narrowed to where and why the effect runs, and where it goes.
        assert<Equal<typeof state.kind, "building">>();
        assert<Equal<typeof event, Readonly<{ type: "DONE" }>>>();
        assert<Equal<typeof to, "ready">>();
        return { kind: "ready", model: state.model, builtAt: Date.now() };
      },
      refund: async (_ctx, { state, event }) => {
        // The fragment's OOPS runs from building and ready, so state is either.
        assert<Equal<typeof state.kind, "building" | "ready">>();
        assert<Equal<typeof event.type, "DONE" | "OOPS" | "LATE">>();
        return { kind: "failed", model: state.model, error: "error" in event ? event.error : event.type, refunded: 9 };
      },
    },
    links: {
      // The rows to tell, as IDs. It sees the state the step left: BUILD_FAILED is sent from building.
      "project.BUILD_FAILED": ({ row, state }) => (assert<Equal<typeof state.kind, "building">>(), row.projectId),
    },
  },
);
void probe;

const rules = { ...base, states: { start, building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } }, ...ends } } as const;
defineMachine(schema, rules, {
  effects: {
    ...effects,
    // @ts-expect-error an effect returns the whole state: `kind` too
    finish: async () => ({ model: "primary", builtAt: 1 }),
  },
});
defineMachine(schema, rules, {
  effects: {
    ...effects,
    // @ts-expect-error the state its transition goes to, not another
    finish: async () => ({ kind: "failed", model: "primary", error: "x", refunded: 9 }) as const,
  },
});
defineMachine(schema, rules, {
  effects: {
    ...effects,
    // @ts-expect-error builtAt is a number
    finish: async () => ({ kind: "ready", model: "primary", builtAt: "now" }) as const,
  },
});
defineMachine(schema, rules, {
  effects: {
    ...effects,
    // @ts-expect-error a spread can't carry another state's data in: `refunded` is failed's, not ready's
    finish: async () => ({ ...{ model: "primary", refunded: 9 }, kind: "ready", builtAt: 1 }) as const,
  },
});
// @ts-expect-error every effect a transition names needs code: refund is missing
defineMachine(schema, rules, { effects: { begin: effects.begin, finish: effects.finish } });

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: {
          DONE: [
            { to: "ready", effect: "finish" },
            // @ts-expect-error one item of a list: failed has data, so it needs an effect
            { to: "failed" },
          ],
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: {
          // @ts-expect-error a typo in a target
          DONE: { to: "redy", effect: "finish" },
          // @ts-expect-error a guard that isn't declared
          OOPS: { to: "failed", effect: "refund", guard: "isGood" },
        },
      },
      ...ends,
    },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: {
          // @ts-expect-error an event the machine doesn't declare
          SLAM: { to: "ready", effect: "finish" },
          // @ts-expect-error a misspelled option
          OOPS: { to: "failed", effect: "refund", gaurd: "isGood" },
        },
      },
      ...ends,
    },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: {
          DONE: { to: "ready", effect: "finish" },
          OOPS: { to: "failed", effect: "refund" },
          // @ts-expect-error `to` its own state isn't a re-entry: leave `to` out to stay put
          NUDGE: { to: "building", effect: "begin" },
        },
      },
      ...ends,
    },
  },
  { effects },
);

// Links: each says what a refusal does, in the rules' own type, and a timer's can't roll back.
defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: {
          // @ts-expect-error a link without onRefused
          DONE: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED" }] },
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  { effects, links: { "project.BUILD_SUCCEEDED": () => [] } },
);
defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        timers: { LATE: { at: "timeoutAt", after: 1_000 } },
        on: {
          DONE: { to: "ready", effect: "finish" },
          // @ts-expect-error a timer's transitions send with ignore: a refusal would fail its step on every retry
          LATE: { to: "failed", effect: "refund", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "rollback" }] },
          OOPS: { to: "failed", effect: "refund", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "rollback" }] },
        },
      },
      ...ends,
    },
  },
  { effects, links: { "project.BUILD_FAILED": () => [] } },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: {
          DONE: { to: "ready", effect: "finish" },
          // @ts-expect-error an empty list takes the event and does nothing
          OOPS: [],
        },
      },
      ...ends,
    },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        on: { DONE: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED", onRefused: "ignore" }] }, OOPS: { to: "failed", effect: "refund" } },
      },
      ...ends,
    },
  },
  {
    effects,
    links: {
      // @ts-expect-error a link's rows are IDs, not strings
      "project.BUILD_SUCCEEDED": () => "projects",
    },
  },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      // @ts-expect-error a start can't send: its row may be born inside its creator's step
      start: { on: { MAKE: { to: "building", effect: "begin", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "ignore" }] } } },
      building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } },
      ...ends,
    },
  },
  { effects, links: { "project.BUILD_FAILED": () => [] } },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: {
        // @ts-expect-error a timer's `at` must be a number field of the state's data
        timers: { LATE: { at: "model" } },
        on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" }, LATE: { to: "failed", effect: "refund" } },
      },
      ...ends,
    },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      // @ts-expect-error a start transition picks the state the row starts in
      start: { on: { MAKE: { effect: "begin" } } },
      building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } },
      ...ends,
    },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    // @ts-expect-error every state in the union needs rules: cancelled is missing
    states: { start, building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } }, ready: {}, failed: {}, timedOut: {} },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    // @ts-expect-error a row is born by an event: `start` is required
    states: { building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } }, ...ends },
  },
  { effects },
);

defineMachine(
  schema,
  {
    ...base,
    states: {
      start,
      building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } },
      ...ends,
      // @ts-expect-error a state that isn't in the schema's union
      queued: {},
    },
  },
  { effects },
);

// A link needs its code, and a role its check.
defineMachine(
  schema,
  {
    ...base,
    callers: { kid: "Only kids." },
    events: { kid: { MAKE: {} }, server: { DONE: {} } },
    states: {
      start,
      building: { on: { DONE: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED", onRefused: "ignore" }] } } },
      ...ends,
    },
  },
  // @ts-expect-error `callers.kid` and `links["project.BUILD_SUCCEEDED"]` are missing
  { effects: { begin: effects.begin, finish: effects.finish } },
);

// --------------------------------------------- An `at` timer's field is required

// A number field, but optional: when it's missing there's no due time.
const looseSchema = defineSchema({
  tasks: defineTable({ state: v.union(v.object({ kind: v.literal("waiting"), retryAt: v.optional(v.number()) }), v.object({ kind: v.literal("done") })) }),
});
defineMachine(
  looseSchema,
  {
    name: "task",
    table: "tasks",
    events: { server: { MAKE: {} } },
    states: {
      start: { on: { MAKE: { to: "done" } } },
      // @ts-expect-error retryAt is optional, so it can't be a due time
      waiting: { timers: { DUE: { at: "retryAt" } }, on: { DUE: { to: "done" } } },
      done: {},
    },
  },
  {},
);

// ------------------------------------------------------ Write enforcement

export async function appWrites() {
  // The app's own fields and tables are the app's.
  await ctx.db.patch("projects", projectId, { name: "Space dog game" });
  await ctx.db.insert("accounts", { subject: "sam", name: "Sam", credits: 10 });
  await ctx.db.patch("accounts", accountId, { credits: 50 });
  await ctx.db.delete("accounts", accountId);

  // @ts-expect-error the state belongs to the project machine
  await ctx.db.patch("projects", projectId, { state: { kind: "noApp" } });
  await ctx.db.patch("versions", versionId, {
    // @ts-expect-error a version's state belongs to the version machine
    state: { kind: "ready", model: "primary", builtAt: 1 },
  });
  // @ts-expect-error projects are born by project.create(), which picks the state
  await ctx.db.insert("projects", { accountId, name: "Sneaky", nextNumber: 1, state: { kind: "noApp" } });
  // @ts-expect-error a replace rewrites the state too
  await ctx.db.replace("projects", projectId, { accountId, name: "Sneaky", nextNumber: 1, state: { kind: "noApp" } });
  // @ts-expect-error deleting a building version would leave its project building forever: a final state, or purge()
  await ctx.db.delete("versions", versionId);
  await ctx.db.patch("versions", versionId, {
    // @ts-expect-error a version's deadline is part of its state: pushing it back is the version machine's
    state: { kind: "building", model: "primary", timeoutAt: 0 },
  });
}
