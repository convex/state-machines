import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import type { MutationCtx as RawMutationCtx } from "./_generated/server";
import type { MutationCtx } from "./functions";
import { defineMachine, machineTables, type GuardCtx } from "./lib/machine";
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

// An endpoint takes one role's events. What a version sends isn't among them.
assert<
  Equal<
    (typeof project)["events"]["owner"]["type"],
    { type: "CREATE" } | { type: "BUILD" } | { type: "EDIT"; prompt: string } | { type: "RETRY" } | { type: "PROMOTE" } | { type: "DELETE" }
  >
>();
assert<Equal<(typeof version)["events"]["server"]["type"], { type: "SUCCEEDED" } | { type: "FAILED"; error: string } | { type: "TRY_FALLBACK" }>>();
// The version has no roles: its events come from the server, its project and its timer.
assert<Equal<keyof (typeof version)["events"], "server">>();

// ------------------------------------------------ Who may send what

declare const ctx: MutationCtx; // the app's mutation or internalMutation (functions.ts)
declare const rawCtx: RawMutationCtx;
declare const projectId: Id<"projects">;
declare const versionId: Id<"versions">;
declare const accountId: Id<"accounts">;

export async function senders() {
  await project.send(ctx, projectId, { type: "BUILD" });
  await version.sendServer(ctx, versionId, { type: "SUCCEEDED" });
  await version.sendServer(rawCtx, versionId, { type: "FAILED", error: "no" });
  // @ts-expect-error SUCCEEDED is a server event: `send` takes a role's events only
  await version.send(ctx, versionId, { type: "SUCCEEDED" });
  // @ts-expect-error CANCEL only comes from the project machine's links
  await version.sendServer(ctx, versionId, { type: "CANCEL" });
  // @ts-expect-error a timer's event comes from its timer
  await version.sendServer(ctx, versionId, { type: "TIMED_OUT" });
  // @ts-expect-error a version's ID isn't a project's
  await project.send(ctx, versionId, { type: "BUILD" });
  // A stale click is refused at runtime; the state it saw is typed by the schema.
  await project.send(ctx, projectId, { type: "DELETE" }, { expectedState: { kind: "ready", current: versionId } });
  // @ts-expect-error not a state the schema has
  await project.send(ctx, projectId, { type: "DELETE" }, { expectedState: { kind: "ready" } });
}

// A row is born by a start event, with its own fields: the machine picks the state.
export async function creates() {
  const result = await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "CREATE" });
  if (result.status === "done") assert<Equal<typeof result.id, Id<"projects">>>();
  // @ts-expect-error BUILD isn't how a project is born
  await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1 }, { type: "BUILD" });
  // @ts-expect-error the state isn't the caller's to pick
  await project.create(ctx, { accountId, name: "Quiz", nextNumber: 1, state: { kind: "noApp" } }, { type: "CREATE" });
  // @ts-expect-error a version is born only by its project's BUILD
  await version.createServer(ctx, { projectId, number: 1, purpose: "create", request: "x", cost: 9 }, { type: "BUILD" });
}

// ----------------------------------------- The code behind each name is typed

type ProjectCode = (typeof project)["implementation"];
type EffectArgs<N extends keyof ProjectCode["effects"]> = Parameters<ProjectCode["effects"][N]>[1];
// A link's event says which machine and row sent it; a caller's doesn't.
assert<Equal<EffectArgs<"useBuild">["from"], { machine: "version"; id: string }>>();
assert<Equal<EffectArgs<"startEdit">["from"], undefined>>();
// The payload a version's link carries is the project's to type: an Id<"versions">.
assert<Equal<EffectArgs<"useBuild">["event"], { type: "BUILD_SUCCEEDED"; version: Id<"versions"> }>>();
// An effect returns the whole state it enters, and staying put the whole state it's in.
assert<Equal<Awaited<ReturnType<ProjectCode["effects"]["useEarlierVersion"]>>, { kind: "ready"; current: Id<"versions"> }>>();
// A link's `to` sees the state the step left: CANCEL is sent from building or editing.
type CancelArgs = Parameters<ProjectCode["links"]["version.CANCEL"]["to"]>[0];
assert<Equal<CancelArgs["state"]["kind"], "building" | "editing">>();
// Guards and callers read, and see who's asking. Nothing else: no runQuery, no storage.
assert<Equal<Parameters<ProjectCode["guards"]["isItsBuild"]>[0], GuardCtx<DataModel>>>();
export function guardCtx(guard: GuardCtx<DataModel>) {
  // @ts-expect-error a guard can't run another function
  void guard.runQuery;
  // @ts-expect-error nor write
  void guard.db.insert;
}
// The effect's `create` takes the machines its transition declares, born by an event from this one.
type Create = EffectArgs<"startBuild">["create"];
export async function effectCreates(create: Create, fields: (typeof version)["~types"]["fields"]) {
  await create(version, fields, { type: "BUILD" });
  // @ts-expect-error CANCEL isn't how a version is born
  await create(version, fields, { type: "CANCEL" });
  // @ts-expect-error BUILD doesn't declare `creates: "project"`
  await create(project, { accountId, name: "x", nextNumber: 1 }, { type: "CREATE" });
}

// -------------------------------- Transitions must produce the next state

// A small machine on `versions.state`, to probe the rules.
const base = {
  name: "probe",
  table: "versions",
  events: { server: { MAKE: {}, DONE: {}, OOPS: { error: v.string() } } },
} as const;
const start = { on: { MAKE: { to: "building", effect: "begin" } } } as const;
const ends = { ready: {}, failed: {}, timedOut: {}, cancelled: {} } as const;
const effects = {
  begin: async () => ({ kind: "building", model: "primary" }) as const,
  finish: async () => ({ kind: "ready", model: "primary", builtAt: 1 }) as const,
  refund: async () => ({ kind: "failed", model: "primary", error: "x", refunded: 9 }) as const,
};
const probe = defineMachine(
  schema,
  {
    ...base,
    guards: { isGood: "It isn't good." },
    states: {
      start,
      building: {
        timers: { LATE: { after: 1_000 } },
        on: {
          // A guarded list type-checks, and each item is checked.
          DONE: [
            { to: "ready", guard: "isGood", effect: "finish" },
            { to: "failed", effect: "refund" },
          ],
          OOPS: { to: "failed", effect: "refund" },
          LATE: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  {
    guards: { isGood: () => true },
    effects: {
      begin: async () => ({ kind: "building", model: "primary" }),
      finish: async (_ctx, { state, event, to }) => {
        // Narrowed to where and why the effect runs, and where it goes.
        assert<Equal<typeof state.kind, "building">>();
        assert<Equal<typeof event, { type: "DONE" }>>();
        assert<Equal<typeof to, "ready">>();
        return { kind: "ready", model: state.model, builtAt: Date.now() };
      },
      refund: async (_ctx, { state, event }) => {
        assert<Equal<typeof event.type, "DONE" | "OOPS" | "LATE">>();
        return { kind: "failed", model: state.model, error: "error" in event ? event.error : event.type, refunded: 9 };
      },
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
    states: { start, building: { on: { DONE: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED" }] } } }, ...ends },
  },
  // @ts-expect-error `callers.kid` and `links["project.BUILD_SUCCEEDED"]` are missing
  { effects: { begin: effects.begin, finish: effects.finish } },
);

// --------------------------------------------- An `at` timer's field is required

// A number field, but optional: when it's missing there's no due time.
const looseSchema = defineSchema({
  ...machineTables,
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
  await ctx.db.insert("accounts", { name: "Sam", credits: 10 });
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
  // @ts-expect-error deleting a building version would leave its project building forever: remove() it
  await ctx.db.delete("versions", versionId);
  // @ts-expect-error the library's tables are the library's
  await ctx.db.insert("machineHistory", { machine: "project", subject: projectId, event: "BUILD", from: "noApp", to: "ready", by: "owner" });
}
