import { v, type GenericId } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import fixtureSchema from "./fixtures/schema.fixture";
import { guardFixtureWrites, ticket } from "./fixtures/shapes.fixture";
import type { MutationCtx } from "./functions";
import { machinesFor } from "./lib/machine";
import { defineMachine } from "./machines";
import { project } from "./project";
import { version } from "./version";

// Compile-time checks only: `tsc --noEmit -p convex` type-checks this file
// and nothing runs it (two dots in the name, so Convex doesn't deploy it).
// Each @ts-expect-error must really be an error, or tsc fails.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;

// ------------------------------------------- States come from the schema

type ProjectStatus = (typeof project)["~types"]["status"];
assert<Equal<ProjectStatus, "noApp" | "building" | "failed" | "ready" | "editing" | "deleted">>();
assert<Equal<Doc<"projects">["stage"]["status"], ProjectStatus>>();
assert<
  Equal<(typeof version)["~types"]["status"], "building" | "ready" | "failed" | "timedOut" | "cancelled">
>();
// Illegal combinations aren't representable: only ready and editing have
// `current`, and building can't be without its version.
assert<Equal<Extract<Doc<"projects">["stage"], { current: unknown }>["status"], "ready" | "editing">>();
assert<
  Equal<Extract<Doc<"projects">["stage"], { status: "building" }>, { status: "building"; building: Id<"versions"> }>
>();

// Callers' events come from the validators. What only a version can send
// (BUILD_SUCCEEDED, BUILD_FAILED) isn't among them.
assert<
  Equal<
    Parameters<typeof project.send>[2],
    | { type: "CREATE" }
    | { type: "EDIT"; prompt: string }
    | { type: "RETRY" }
    | { type: "PROMOTE" }
    | { type: "DELETE" }
  >
>();

// -------------------------------- Transitions must produce the next data

// A small machine on `versions.build`, to probe the rules.
const base = {
  id: "probe",
  table: "versions",
  field: "build",
  initial: "building",
  events: { DONE: {}, OOPS: { error: v.string() } },
  effects: {
    finish: { returns: "ready", description: "Saves the app." },
    refund: { returns: "failed", description: "Refunds." },
    refundTimeout: { returns: "timedOut", description: "Refunds." },
    cancel: { returns: "cancelled", description: "Refunds." },
  },
} as const;
const after = { ms: 1_000, to: "timedOut", effect: "refundTimeout" } as const;
const ends = {
  ready: { final: true },
  failed: { final: true },
  timedOut: { final: true },
  cancelled: { final: true },
} as const;

const probe = defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: { DONE: { to: "ready", effect: "finish" }, OOPS: { to: "failed", effect: "refund" } },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: {
        // @ts-expect-error ready has data (model, builtAt), so entering it needs an effect
        DONE: { to: "ready" },
      },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: {
        // @ts-expect-error refund returns failed's data, not ready's
        DONE: { to: "ready", effect: "refund" },
      },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: {
        // @ts-expect-error a typo in a target
        DONE: { to: "redy", effect: "finish" },
      },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: {
        // @ts-expect-error an event the machine doesn't declare
        SLAM: { to: "ready", effect: "finish" },
      },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: {
        // @ts-expect-error a guard that isn't declared
        DONE: { to: "ready", effect: "finish", guard: "isGood" },
      },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: {
      after,
      on: {
        // @ts-expect-error a misspelled option
        DONE: { to: "ready", effect: "finish", gaurd: "isGood" },
      },
    },
    ...ends,
  },
});

defineMachine({
  ...base,
  // @ts-expect-error every state in the union needs rules: cancelled is missing
  states: {
    building: { after },
    ready: { final: true },
    failed: { final: true },
    timedOut: { final: true },
  },
});

defineMachine({
  ...base,
  states: {
    building: { after },
    ...ends,
    // @ts-expect-error a state that isn't in the schema's union
    queued: {},
  },
});

defineMachine({
  ...base,
  states: {
    // @ts-expect-error building's member has a timer, so it needs `after`
    building: { on: { DONE: { to: "ready", effect: "finish" } } },
    ...ends,
  },
});

defineMachine({
  ...base,
  states: {
    building: { after },
    ...ends,
    // @ts-expect-error ready's member has no timer
    ready: { after: { ms: 1, to: "failed", effect: "refund" } },
  },
});

defineMachine({
  ...base,
  // @ts-expect-error the initial state must be in the union
  initial: "queued",
  states: { building: { after }, ...ends },
});

// A field that isn't a union of states has no states, so every state errors
// too. One line, so the one directive covers them.
// @ts-expect-error the machine's field must be a union field on its table
defineMachine({ ...base, field: "request", states: { building: { after }, ...ends } });

// --------------------------------------------- The code behind each name

probe.implement({
  effects: {
    finish: async (_ctx, { state, event }) => {
      // Narrowed to where and why the effect runs.
      assert<Equal<typeof state.status, "building">>();
      assert<Equal<typeof event, { type: "DONE" }>>();
      return { model: state.model, builtAt: Date.now() };
    },
    refund: async (_ctx, { state, event }) => ({ model: state.model, error: event.error, refunded: 9 }),
    refundTimeout: async (_ctx, { state }) => ({ model: state.model, refunded: 9 }),
    cancel: async () => ({ refunded: 9 }),
  },
});

probe.implement({
  effects: {
    finish: async () => ({ model: "primary", builtAt: 1 }),
    // @ts-expect-error failed's data needs `error` and `refunded` too
    refund: async () => ({ model: "primary" }),
    refundTimeout: async () => ({ model: "primary", refunded: 9 }),
    cancel: async () => ({ refunded: 9 }),
  },
});

probe.implement({
  effects: {
    // @ts-expect-error builtAt is a number
    finish: async () => ({ model: "primary", builtAt: "now" }),
    refund: async () => ({ model: "primary", error: "x", refunded: 9 }),
    refundTimeout: async () => ({ model: "primary", refunded: 9 }),
    cancel: async () => ({ refunded: 9 }),
  },
});

probe.implement({
  // @ts-expect-error every declared effect needs code: cancel is missing
  effects: {
    finish: async () => ({ model: "primary", builtAt: 1 }),
    refund: async () => ({ model: "primary", error: "x", refunded: 9 }),
    refundTimeout: async () => ({ model: "primary", refunded: 9 }),
  },
});

// ------------------------------------------------------ Write enforcement

declare const ctx: MutationCtx; // the app's guarded mutation ctx (functions.ts)
declare const projectId: Id<"projects">;
declare const versionId: Id<"versions">;
declare const accountId: Id<"accounts">;

export async function appWrites() {
  // The app's own fields and tables are the app's.
  await ctx.db.patch("projects", projectId, { name: "Space dog game" });
  await ctx.db.insert("accounts", { name: "Sam", credits: 10 });
  await ctx.db.patch("accounts", accountId, { credits: 50 });

  // @ts-expect-error the stage belongs to the project machine
  await ctx.db.patch("projects", projectId, { stage: { status: "noApp" } });
  // @ts-expect-error so does its rev
  await ctx.db.patch("projects", projectId, { stageRev: 9 });
  await ctx.db.patch("versions", versionId, {
    // @ts-expect-error a version's build belongs to the version machine
    build: { status: "ready", model: "primary", builtAt: 1 },
  });
  // @ts-expect-error projects are created by project.create(), which sets the stage
  await ctx.db.insert("projects", {
    accountId,
    name: "Sneaky",
    nextNumber: 1,
    stage: { status: "noApp" },
    stageRev: 0,
  });
  // @ts-expect-error a replace rewrites the stage too
  await ctx.db.replace("projects", projectId, {
    accountId,
    name: "Sneaky",
    nextNumber: 1,
    stage: { status: "noApp" },
    stageRev: 0,
  });
}

// --------------------------------------------- A row that is the union

declare const fixtureCtx: Parameters<typeof ticket.create>[0];
declare const ticketId: GenericId<"tickets">;
assert<Equal<(typeof ticket)["~types"]["status"], "open" | "closed">>();

export async function tickets() {
  // create takes the shared fields, then the initial state's own data.
  await ticket.create(fixtureCtx, { title: "Too loud" }, { openedBy: "Mia" });
  // @ts-expect-error open's own data (openedBy) is required
  await ticket.create(fixtureCtx, { title: "Too loud" });
  const db = guardFixtureWrites(fixtureCtx.db as never);
  await db.patch("tickets", ticketId, { title: "Lasers are too loud" });
  // @ts-expect-error the status is the machine's
  await db.patch("tickets", ticketId, { status: "closed" });
  // @ts-expect-error and so is each state's own data
  await db.patch("tickets", ticketId, { openedBy: "Dad" });
}

// An effect on a row union returns its state's own data, which doesn't
// include the shared fields. TypeScript doesn't flag an extra key in an
// async function's returned object, so the library refuses one at runtime
// (BAD_EFFECT_DATA) rather than let an effect rewrite `title` by the back door.
machinesFor(fixtureSchema)
  .defineMachine({
    id: "ticketProbe",
    table: "tickets",
    initial: "open",
    events: { CLOSE: {} },
    effects: { close: { returns: "closed", description: "Closes it." } },
    states: { open: { on: { CLOSE: { to: "closed", effect: "close" } } }, closed: {} },
  })
  .implement({
    effects: {
      // @ts-expect-error closed's own data needs `resolution`
      close: async (_ctx, { row }) => {
        assert<Equal<typeof row.openedBy, string>>();
        return { title: row.title };
      },
    },
  });
