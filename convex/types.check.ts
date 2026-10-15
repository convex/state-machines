import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx as RawMutationCtx } from "./_generated/server";
import { defineMachine, type MutationCtx } from "./machines";
import type { ServerMark } from "./lib/machine";
import { project } from "./project";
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

// Public endpoints take public events only. What a version sends
// (BUILD_SUCCEEDED, BUILD_FAILED) isn't among them.
assert<
  Equal<
    (typeof project)["publicEvents"]["type"],
    { type: "CREATE" } | { type: "EDIT"; prompt: string } | { type: "RETRY" } | { type: "PROMOTE" } | { type: "DELETE" }
  >
>();
// The version takes no public events at all: the pipeline's are server events.
assert<Equal<(typeof version)["publicEvents"]["type"], never>>();

// ------------------------------------------------ Who may send what

declare const publicCtx: MutationCtx; // the app's public mutation (functions.ts)
declare const serverCtx: MutationCtx & ServerMark; // its internalMutation
declare const rawCtx: RawMutationCtx;
declare const projectId: Id<"projects">;
declare const versionId: Id<"versions">;
declare const accountId: Id<"accounts">;

export async function senders() {
  await project.send(publicCtx, projectId, { type: "CREATE" });
  await version.send(serverCtx, versionId, { type: "SUCCEEDED" });
  // @ts-expect-error SUCCEEDED is a server event: a public mutation can't send it
  await version.send(publicCtx, versionId, { type: "SUCCEEDED" });
  // @ts-expect-error nor can a raw one
  await version.send(rawCtx, versionId, { type: "FAILED", error: "no" });
  // @ts-expect-error CANCEL only comes from the project machine's links
  await version.send(serverCtx, versionId, { type: "CANCEL" });
  // @ts-expect-error a timer's event comes from its timer
  await version.send(serverCtx, versionId, { type: "TIMED_OUT" });
  // A stale click is refused at runtime; the state it saw is typed by the schema.
  await project.send(publicCtx, projectId, { type: "DELETE" }, { expectedState: { kind: "ready", current: versionId } });
  // @ts-expect-error not a state the schema has
  await project.send(publicCtx, projectId, { type: "DELETE" }, { expectedState: { kind: "ready" } });
}

// A link is typed by what the receiver declares from this sender.
type FinishArgs = Parameters<(typeof version)["implementation"]["effects"]["finish"]>[1];
declare const link: FinishArgs["send"];
link(project, projectId, { type: "BUILD_SUCCEEDED" });
// @ts-expect-error the project doesn't receive CREATE from a version
link(project, projectId, { type: "CREATE" });
// @ts-expect-error a version's ID isn't a project's
link(project, versionId, { type: "BUILD_FAILED" });

// create starts a row in one of the machine's start states, with its data.
export async function creates() {
  await project.create(publicCtx, { accountId, name: "Quiz", nextNumber: 1, state: { kind: "noApp" } });
  // @ts-expect-error a project starts in noApp, not ready
  await project.create(publicCtx, { accountId, name: "Quiz", nextNumber: 1, state: { kind: "ready", current: versionId } });
}

// -------------------------------- Transitions must produce the next data

// A small machine on `versions.state`, to probe the rules.
const base = {
  name: "probe",
  table: "versions",
  initial: "building",
  events: { server: { DONE: {}, OOPS: { error: v.string() } } },
} as const;
const ends = { ready: {}, failed: {}, timedOut: {}, cancelled: {} } as const;
const code = {
  effects: {
    finish: async () => ({ model: "primary", builtAt: 1 }),
    refund: async () => ({ model: "primary", error: "x", refunded: 9 }),
  },
};

const probe = defineMachine(
  {
    ...base,
    guards: { isGood: "It isn't good." },
    states: {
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
      finish: async (_ctx, { state, event, to }) => {
        // Narrowed to where and why the effect runs, and where it goes.
        assert<Equal<typeof state.kind, "building">>();
        assert<Equal<typeof event, { type: "DONE" }>>();
        assert<Equal<typeof to, "ready">>();
        return { model: state.model, builtAt: Date.now() };
      },
      refund: async (_ctx, { state, event }) => {
        assert<Equal<typeof event.type, "DONE" | "OOPS" | "LATE">>();
        return { model: state.model, error: "error" in event ? event.error : event.type, refunded: 9 };
      },
    },
  },
);
void probe;

defineMachine(
  {
    ...base,
    states: {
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
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: {
        on: {
          // @ts-expect-error ready has data (model, builtAt), so entering it needs an effect
          DONE: { to: "ready" },
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: {
        on: {
          // @ts-expect-error a typo in a target
          DONE: { to: "redy", effect: "finish" },
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: {
        on: {
          // @ts-expect-error an event the machine doesn't declare
          SLAM: { to: "ready", effect: "finish" },
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: {
        on: {
          // @ts-expect-error a guard that isn't declared
          DONE: { to: "ready", effect: "finish", guard: "isGood" },
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: {
        on: {
          // @ts-expect-error a misspelled option
          DONE: { to: "ready", effect: "finish", gaurd: "isGood" },
          OOPS: { to: "failed", effect: "refund" },
        },
      },
      ...ends,
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: {
        // @ts-expect-error a timer's `at` must be a number field of the state's data
        timers: { LATE: { at: "model" } },
        on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" }, LATE: { to: "failed", effect: "refund" } },
      },
      ...ends,
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    // @ts-expect-error every state in the union needs rules: cancelled is missing
    states: {
      building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } },
      ready: {},
      failed: {},
      timedOut: {},
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    states: {
      building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } },
      ...ends,
      // @ts-expect-error a state that isn't in the schema's union
      queued: {},
    },
  },
  code,
);

defineMachine(
  {
    ...base,
    // @ts-expect-error the start states must be in the union
    initial: "queued",
    states: { building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } }, ...ends },
  },
  code,
);

// --------------------------------------------- The code behind each name

const rules = {
  ...base,
  states: { building: { on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } } }, ...ends },
} as const;

defineMachine(rules, {
  effects: {
    finish: async () => ({ model: "primary", builtAt: 1 }),
    // @ts-expect-error failed's data needs `error` and `refunded` too
    refund: async () => ({ model: "primary" }),
  },
});

defineMachine(rules, {
  effects: {
    // @ts-expect-error builtAt is a number
    finish: async () => ({ model: "primary", builtAt: "now" }),
    refund: async () => ({ model: "primary", error: "x", refunded: 9 }),
  },
});

defineMachine(rules, {
  // @ts-expect-error every effect a transition names needs code: refund is missing
  effects: { finish: async () => ({ model: "primary", builtAt: 1 }) },
});

// Staying put takes a partial update, or nothing.
type Fallback = ReturnType<(typeof version)["implementation"]["effects"]["tryNextModel"]>;
assert<Equal<Fallback, Promise<{ model?: string } | void>>>();

// ------------------------------------------------------ Write enforcement

export async function appWrites() {
  // The app's own fields and tables are the app's.
  await publicCtx.db.patch("projects", projectId, { name: "Space dog game" });
  await publicCtx.db.insert("accounts", { name: "Sam", credits: 10 });
  await publicCtx.db.patch("accounts", accountId, { credits: 50 });

  // @ts-expect-error the state belongs to the project machine
  await publicCtx.db.patch("projects", projectId, { state: { kind: "noApp" } });
  await publicCtx.db.patch("versions", versionId, {
    // @ts-expect-error a version's state belongs to the version machine
    state: { kind: "ready", model: "primary", builtAt: 1 },
  });
  // @ts-expect-error projects are created by project.create(), which checks the start state
  await publicCtx.db.insert("projects", { accountId, name: "Sneaky", nextNumber: 1, state: { kind: "noApp" } });
  // @ts-expect-error a replace rewrites the state too
  await publicCtx.db.replace("projects", projectId, { accountId, name: "Sneaky", nextNumber: 1, state: { kind: "noApp" } });
}
