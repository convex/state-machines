import rule from "./no-optional-on-machine-tables.js";
import { syntaxTester, typed, typedTester } from "./testing.js";

// The mistakes an agent makes in the schema when a state needs more data:
// an optional or nullable field next to the machine's union, instead of a
// field in that state's member. The settings are this app's ownership.json
// (projects.stage, versions.build, the tickets row, lamps.power and color).

// convex/schema.ts as it is.
const schema = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { projectStage, versionBuild } from "./states";

export default defineSchema({
  accounts: defineTable({
    name: v.string(),
    credits: v.number(),
  }),
  projects: defineTable({
    accountId: v.id("accounts"),
    name: v.string(),
    nextNumber: v.number(),
    stage: projectStage,
    stageRev: v.number(),
  })
    .index("by_account", ["accountId"])
    .index("by_stage", ["stage.status"]),
  versions: defineTable({
    projectId: v.id("projects"),
    number: v.number(),
    kind: v.union(v.literal("create"), v.literal("edit")),
    request: v.string(),
    cost: v.number(),
    build: versionBuild,
  })
    .index("by_project", ["projectId", "number"])
    .index("by_build", ["build.status"]),
});`;

// The versions table with one more field.
const versionsWith = (field) => `defineSchema({
  versions: defineTable({
    projectId: v.id("projects"),
    cost: v.number(),
    ${field}
    build: versionBuild,
  }).index("by_build", ["build.status"]),
});`;

const optional = (path, how = "optional") => ({
  messageId: "optional",
  data: {
    path,
    how,
    owner: "the version machine's state (versions.build)",
    union: "versionBuild",
  },
});

syntaxTester.run("no-optional-on-machine-tables", rule, {
  valid: [
    schema,
    // Common fields every state needs are required.
    versionsWith(`thumbnailUrl: v.string(),`),
    // Optional fields on a table no machine holds are the app's business.
    `defineSchema({ accounts: defineTable({ name: v.string(), avatarUrl: v.optional(v.string()) }) });`,
    // State-specific data goes in that state's member, optional or not.
    `const versionBuild = v.union(
      v.object({ status: v.literal("building"), model: v.string(), timer: machineTimer }),
      v.object({ status: v.literal("failed"), model: v.string(), error: v.string(), hint: v.optional(v.string()) }),
    );
    defineSchema({ versions: defineTable({ projectId: v.id("projects"), build: versionBuild }) });`,
    // A row that is the union, with its shared fields required, and
    // optional data in one state's member.
    `const ticket = v.union(
      v.object({ status: v.literal("open"), title: v.string(), rev: v.number(), openedBy: v.string(), assignee: v.optional(v.string()) }),
      v.object({ status: v.literal("closed"), title: v.string(), rev: v.number(), resolution: v.string() }),
    );
    defineSchema({ tickets: defineTable(ticket).index("by_status", ["status"]) });`,
    // Required in one state and optional in another is a real per-state
    // shape: an open ticket always has an assignee, a closed one may not.
    `const ticket = v.union(
      v.object({ status: v.literal("open"), title: v.string(), rev: v.number(), assignee: v.string() }),
      v.object({ status: v.literal("closed"), title: v.string(), rev: v.number(), assignee: v.optional(v.string()) }),
    );
    defineSchema({ tickets: defineTable(ticket) });`,
    // Data several states share, repeated through a spread (in states.ts
    // the three ends that refund each have `refunded`).
    `const ended = { refunded: v.number() };
    const versionBuild = v.union(
      v.object({ status: v.literal("building"), model: v.string(), timer: machineTimer }),
      v.object({ status: v.literal("failed"), model: v.string(), error: v.string(), ...ended }),
      v.object({ status: v.literal("cancelled"), ...ended }),
    );`,
    // The machine's own timer has an optional `job`, inside one state.
    `const versionBuild = v.union(
      v.object({ status: v.literal("building"), timer: v.object({ job: v.optional(v.id("_scheduled_functions")), dueAt: v.number() }) }),
      v.object({ status: v.literal("ready"), builtAt: v.number() }),
    );`,
    // Known misses: shapes that aren't optional but can still carry one
    // state's data on every row (a "" sentinel, an empty array, v.any(), a
    // record). Only review catches those.
    versionsWith(`errorMessage: v.string(),`),
    versionsWith(`errors: v.array(v.string()),`),
    versionsWith(`extra: v.any(),`),
    versionsWith(`flags: v.record(v.string(), v.boolean()),`),
    // A union built by a helper isn't read without types.
    `defineSchema({ orders: defineTable({ state: states(["open", "shipped"]), trackingCode: v.optional(v.string()) }) });`,
    // Two machines on one row (the lamps fixture).
    `defineSchema({ lamps: defineTable({ name: v.string(), power: lampPower, color: lampColor }) });`,
    // A union of objects without a status literal isn't a state union.
    `defineSchema({ events: defineTable({ body: v.union(v.object({ text: v.string() }), v.object({ image: v.id("_storage") })), note: v.optional(v.string()) }) });`,
    // Without types, a union imported from another file is only known
    // through ownership.json, which doesn't list orders. With types it's
    // caught (below).
    `import { orderState } from "./orderStates";
    defineSchema({ orders: defineTable({ customer: v.string(), state: orderState, trackingCode: v.optional(v.string()) }) });`,
  ],
  invalid: [
    // The agent's first instinct: a failed build's message, on every version.
    { code: versionsWith(`errorMessage: v.optional(v.string()),`), errors: [optional("versions.errorMessage")] },
    // Nullable, three ways.
    {
      code: versionsWith(`finishedAt: v.union(v.number(), v.null()),`),
      errors: [optional("versions.finishedAt", "nullable")],
    },
    {
      code: versionsWith(`previewUrl: v.nullable(v.string()),`),
      errors: [optional("versions.previewUrl", "nullable")],
    },
    {
      code: versionsWith(`previewUrl: nullable(v.string()),`),
      errors: [optional("versions.previewUrl", "nullable")],
    },
    // The method form, and a helper const.
    { code: versionsWith(`retries: v.number().optional(),`), errors: [optional("versions.retries")] },
    {
      code: `const maybeError = v.optional(v.string());\n${versionsWith(`lastError: maybeError,`)}`,
      errors: [optional("versions.lastError")],
    },
    // Hidden in a shared field set, spread in.
    {
      code: `const audit = { updatedAt: v.number(), failedAt: v.optional(v.number()) };\n${versionsWith(`...audit,`)}`,
      errors: [optional("versions.failedAt")],
    },
    // Nested in a plain object.
    {
      code: versionsWith(`meta: v.object({ startedAt: v.number(), failedAt: v.optional(v.number()) }),`),
      errors: [optional("versions.meta.failedAt")],
    },
    // The full message, on the project's table.
    {
      code: `defineSchema({ projects: defineTable({ name: v.string(), stage: projectStage, stageRev: v.number(), currentVersion: v.optional(v.id("versions")) }) });`,
      errors: [
        {
          message:
            "projects.currentVersion is optional, on a table that holds the project machine's state (projects.stage). If one state has it, put it in that state's member of projectStage; if several do, repeat it in each of their members with a shared spread; if every state does, make it a required field here. Only if it's app data that's optional in every state, keep it and say why: `// eslint-disable-next-line machines/no-optional-on-machine-tables -- <reason>`.",
        },
      ],
    },
    // Making the state itself optional, or the rev.
    {
      code: `import { projectStage } from "./states";
        defineSchema({ projects: defineTable({ name: v.string(), stage: v.optional(projectStage), stageRev: v.optional(v.number()) }) });`,
      errors: [
        {
          message:
            "projects.stage holds the project machine's state, so it must be required: every row is in exactly one state. For 'not started yet', add a state to projectStage in ./states instead.",
        },
        {
          message:
            "projects.stageRev is the project machine's rev, so it must be required: the machine sets it when it creates the row and bumps it on every step. Create the row with `project.create(ctx, fields)` rather than inserting it without one.",
        },
      ],
    },
    // A new table with its union written inline: not in ownership.json yet,
    // but the union's shape says it holds states.
    {
      code: `defineSchema({
        orders: defineTable({
          customer: v.string(),
          state: v.union(
            v.object({ status: v.literal("open") }),
            v.object({ status: v.literal("shipped"), trackingCode: v.string() }),
          ),
          trackingCode: v.optional(v.string()),
        }),
      });`,
      errors: [
        {
          messageId: "optional",
          data: { path: "orders.trackingCode", how: "optional", owner: "a state union (orders.state)", union: "orders.state" },
        },
      ],
    },
    // A row that is the union, with an optional field in every state.
    {
      code: `const ticket = v.union(
        v.object({ status: v.literal("open"), title: v.string(), rev: v.number(), openedBy: v.string(), assignee: v.optional(v.string()) }),
        v.object({ status: v.literal("closed"), title: v.string(), rev: v.number(), resolution: v.string(), assignee: v.optional(v.string()) }),
      );
      defineSchema({ tickets: defineTable(ticket) });`,
      errors: [
        {
          line: 2,
          message:
            "assignee is optional in every member of ticket, so it isn't any state's data. If every state has it, make it required; if only some do, keep it in just those states' members, with a shared spread. Only if it's app data that's optional in every state, keep it and say why: `// eslint-disable-next-line machines/no-optional-on-machine-tables -- <reason>`.",
        },
      ],
    },
    // The agent's second instinct, after the first is refused: the same
    // field moved inside the union, optional in every member (states.ts).
    {
      code: `export const versionBuild = v.union(
        v.object({ status: v.literal("building"), model: v.string(), timer: machineTimer, errorMessage: v.optional(v.string()) }),
        v.object({ status: v.literal("ready"), model: v.string(), builtAt: v.number(), errorMessage: v.optional(v.string()) }),
        v.object({ status: v.literal("failed"), model: v.string(), error: v.string(), errorMessage: v.optional(v.string()) }),
      );`,
      errors: [{ messageId: "optionalEverywhere", line: 2, data: { field: "errorMessage", how: "optional", union: "versionBuild" } }],
    },
    // ... or through a spread every member shares, or nullable in each.
    {
      code: `const loose = { note: v.optional(v.string()) };
        const projectStage = v.union(
          v.object({ status: v.literal("noApp"), ...loose }),
          v.object({ status: v.literal("ready"), current: v.id("versions"), ...loose }),
        );`,
      errors: [{ messageId: "optionalEverywhere", line: 3, data: { field: "note", how: "optional", union: "projectStage" } }],
    },
    {
      code: `defineSchema({
        orders: defineTable({
          state: v.union(
            v.object({ status: v.literal("open"), shippedAt: v.union(v.number(), v.null()) }),
            v.object({ status: v.literal("shipped"), shippedAt: v.nullable(v.number()) }),
          ),
        }),
      });`,
      errors: [{ messageId: "optionalEverywhere", data: { field: "shippedAt", how: "nullable", union: "orders.state" } }],
    },
  ],
});

// With types: a union imported from another module is a state union by its
// type, even for a table ownership.json doesn't list yet.
const prelude = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { orderState } from "./states";`;

typedTester.run("no-optional-on-machine-tables, with types", rule, {
  valid: typed(prelude, [`defineSchema({ orders: defineTable({ customer: v.string(), state: orderState }) });`]),
  invalid: typed(prelude, [
    {
      code: `defineSchema({ orders: defineTable({ customer: v.string(), state: orderState, trackingCode: v.optional(v.string()) }) });`,
      errors: [
        {
          messageId: "optional",
          data: { path: "orders.trackingCode", how: "optional", owner: "a state union (orders.state)", union: "orderState in ./states" },
        },
      ],
    },
    // A helper that returns an optional validator: only its type says so.
    {
      code: `const maybe = <T extends ReturnType<typeof v.string>>(x: T) => v.optional(x);
        function looseString() { return maybe(v.string()); }
        defineSchema({ orders: defineTable({ state: orderState, note: looseString() }) });`,
      errors: [{ messageId: "optional" }],
    },
  ]),
});
