import rule from "./no-direct-state-writes.js";
import { syntaxTester, typed, typedTester } from "./testing.js";

// The mistakes an agent makes when it wants a project or a version in some
// state and doesn't look for the machine: writing the state field, the rev,
// or a whole row. The settings are this app's ownership.json: projects.stage
// and stageRev (project), versions.build (version), the tickets row (ticket),
// lamps.power and lamps.color.

syntaxTester.run("no-direct-state-writes", rule, {
  valid: [
    // The app's own fields and tables are the app's.
    `await ctx.db.patch("projects", projectId, { name: "Space dog game" });`,
    `await ctx.db.insert("accounts", { name: "Sam", credits: 10 });`,
    `await ctx.db.patch("accounts", accountId, { credits: account.credits + 9 });`,
    // A machine module's helper, writing the row's app fields in a step (project.ts).
    `await ctx.db.patch("projects", project._id, { nextNumber: project.nextNumber + 1 });`,
    `await ctx.db.patch("tickets", ticketId, { title: "Lasers are too loud" });`,
    // The way in: events and create().
    `await project.send(ctx, projectId, { type: "EDIT", prompt: "Add lasers" });`,
    `await project.create(ctx, { accountId, name: "Space cat game", nextNumber: 1 });`,
    `await version.create(ctx, { projectId, number: 2, kind: "edit", request, cost: 5 }, { model: "primary" });`,
    // Effects return the next state's data, and the library writes it.
    `export const version = defineMachine(rules).implement({
      effects: {
        finish: async (_ctx, { state }) => ({ model: state.model, builtAt: Date.now() }),
        refundCancel: async (ctx, { row }) => ({ refunded: await refund(ctx, row) }),
      },
    });`,
    `const effects = { useFirstBuild: async (_ctx, { state }) => ({ current: state.building }) };`,
    // Reading state is fine, and deleting a row isn't a state write.
    `if (row.stage.status === "ready") await ctx.db.delete("projects", row._id);`,
    // A table the rule can't name, with nothing a machine owns in it.
    `await ctx.db.patch(table, id, { updatedAt: Date.now() });`,
    `await ctx.db.patch(id, { name });`,
    // Not a db.
    `await cache.patch("projects", id, { stage: "draft" });`,
    `await ctx.runMutation(internal.projects.patch, { stage: "draft" });`,
    // Known misses without types (convex/ is linted with types, which catch
    // the first two): a value from a call, a parameter's keys, and with or
    // without types, a key only known at runtime, spread arguments, and a
    // helper that wraps the db. The runtime guard still throws on all of
    // them, in the app's mutations.
    `await ctx.db.patch("projects", id, buildPatch());`,
    `async function save(ctx, id, fields) { await ctx.db.patch("projects", id, fields); }`,
    `await ctx.db.patch("projects", id, { [pickField()]: next });`,
    `await ctx.db.patch(...args);`,
    `await writeRow(ctx, "projects", id, { stage: next });`,
  ],
  invalid: [
    // The brief's example: a new mutation, and the older patch(id, value)
    // form. With no types the table's unknown, so any machine's field counts.
    {
      code: `export const markReady = mutation({
        args: { projectId: v.id("projects"), versionId: v.id("versions") },
        handler: async (ctx, { projectId, versionId: current }) => {
          await ctx.db.patch(projectId, { stage: { status: "ready", current } });
        },
      });`,
      errors: [
        {
          messageId: "unknownTable",
          line: 4,
          data: {
            method: "patch",
            verb: "writes",
            via: "",
            key: "stage",
            owners: "the project machine's state on projects (convex/project.ts)",
            named: 'ctx.db.patch("<table>", id, value)',
          },
        },
      ],
    },
    // The same with the table named.
    {
      code: `await ctx.db.patch("projects", projectId, { stage: { status: "ready", current: versionId } });`,
      errors: [
        {
          message:
            "This patch writes `stage`, the project machine's state on projects. Only the machine changes it: send it an event with `project.send(ctx, id, event)` (convex/project.ts). If no event does what you need, add a transition to the machine.",
        },
      ],
    },
    // Bumping the rev by hand, to "fix" an expectedRev conflict.
    {
      code: `await ctx.db.patch("projects", id, { stageRev: project.stageRev + 1 });`,
      errors: [{ messageId: "patch", data: { verb: "writes", via: "", key: "stageRev", what: "the project machine's rev", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    // Marking a stuck build done.
    {
      code: `await ctx.db.patch("versions", versionId, { build: { status: "ready", model: "primary", builtAt: Date.now() } });`,
      errors: [{ messageId: "patch" }],
    },
    // A stage built first, then written: shorthand, a spread, a spread of the old stage.
    {
      code: `const stage = { status: "ready", current };
        await ctx.db.patch("projects", id, { stage });`,
      errors: [{ messageId: "patch", data: { verb: "writes", via: "", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    {
      code: `const next = { stage: { status: "ready", current } };
        await ctx.db.patch("projects", id, { ...next, name });`,
      errors: [{ messageId: "patch", data: { verb: "writes", via: " through `...next`", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    {
      code: `await ctx.db.patch("projects", id, { stage: { ...project.stage, status: "ready" } });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: `await ctx.db.patch("projects", id, { name, ...(done ? { stage: { status: "ready", current } } : {}) });`,
      errors: [{ messageId: "patch" }],
    },
    // An update object filled in later.
    {
      code: `const update = {};
        if (args.name) update.name = args.name;
        if (args.versionId) update.stage = { status: "ready", current: args.versionId };
        await ctx.db.patch("projects", args.projectId, update);`,
      errors: [{ messageId: "patch", data: { verb: "writes", via: " through `update`", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    // Computed keys.
    {
      code: `const field = "stage";
        await ctx.db.patch("projects", id, { [field]: next, ["stageRev"]: 0 });`,
      errors: [{ messageId: "patch" }, { messageId: "patch" }],
    },
    // A replace or an insert on a machine's table always writes its state.
    {
      code: `await ctx.db.replace("projects", id, { ...project, name: "Renamed" });`,
      errors: [
        {
          message:
            "A replace on projects rewrites the project machine's state (stage, stageRev). Patch the app's own fields instead, and change the state by sending an event with `project.send(ctx, id, event)` (convex/project.ts).",
        },
      ],
    },
    {
      code: `await ctx.db.insert("versions", {
          projectId, number: 3, kind: "edit", request, cost: 0,
          build: { status: "ready", model: "primary", builtAt: Date.now() },
        });`,
      errors: [
        {
          message:
            "versions rows hold the version machine's state (build), so they're created by `version.create(ctx, fields)` (convex/version.ts), which sets the initial state. Don't insert them directly.",
        },
      ],
    },
    {
      code: `await ctx.db.insert("lamps", { name: "Desk", power: { status: "off" }, color: { status: "white" } });`,
      errors: [{ messageId: "insert", data: { table: "lamps", whose: "the lampColor and lampPower machines'", owned: "color, power", create: "`lampColor.create(ctx, fields)` or `lampPower.create(ctx, fields)`", send: "lampColor.send(ctx, id, event)", module: "convex/fixtures/shapes.fixture.ts" } }],
    },
    // A row that is the union: its status and its states' data are the machine's.
    {
      code: `await ctx.db.patch("tickets", id, { status: "closed", resolution: "Turned them down" });`,
      errors: [
        { messageId: "patch", data: { verb: "writes", via: "", key: "status", what: "the ticket machine's status", table: "tickets", send: "ticket.send(ctx, id, event)", module: "convex/fixtures/shapes.fixture.ts" } },
        { messageId: "patch", data: { verb: "writes", via: "", key: "resolution", what: "part of the ticket machine's state", table: "tickets", send: "ticket.send(ctx, id, event)", module: "convex/fixtures/shapes.fixture.ts" } },
      ],
    },
    // However the db is reached: destructured, renamed, a handler's
    // parameter, cast, a method pulled off it, optional chaining, a
    // template literal table.
    {
      code: `const { db } = ctx; await db.patch("versions", versionId, { build });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: `const database = ctx.db; await database.patch("projects", id, { stage });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: `export const fix = internalMutation({ handler: async ({ db }, { id }) => db.patch("projects", id, { stage: { status: "noApp" } }) });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: `await (ctx.db as any).patch("projects", id, { stage: { status: "noApp" } });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: `const writer = ctx.db as unknown as Writer; await writer.replace("projects", id, fields);`,
      errors: [{ messageId: "replace" }],
    },
    {
      code: `const { patch } = ctx.db; await patch("projects", id, { stage });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: "await ctx.db?.patch(`projects`, id, { stageRev: 0 });",
      errors: [{ messageId: "patch" }],
    },
    {
      code: `await ctx["db"]["patch"]("projects", id, { stage });`,
      errors: [{ messageId: "patch" }],
    },
    // A one-off migration to unstick builds. The table is unknown without
    // types, so any machine's field counts.
    {
      code: `export const unstick = internalMutation({
        handler: async (ctx) => {
          const stuck = await ctx.db.query("versions").withIndex("by_build", (q) => q.eq("build.status", "building")).collect();
          for (const row of stuck) await ctx.db.patch(row._id, { build: { status: "failed", model: row.build.model, error: "stuck", refunded: 0 } });
        },
      });`,
      errors: [{ messageId: "unknownTable", line: 4, data: { method: "patch", verb: "writes", via: "", key: "build", owners: "the version machine's state on versions (convex/version.ts)", named: 'ctx.db.patch("<table>", id, value)' } }],
    },
    // A test helper that makes a project already built, instead of sending
    // CREATE and SUCCEEDED.
    {
      code: `const projectId = await ctx.db.insert("projects", { accountId, name: "Space cat game", nextNumber: 2, stage: { status: "ready", current: versionId }, stageRev: 2 });`,
      errors: [{ messageId: "insert", data: { table: "projects", whose: "the project machine's", owned: "stage, stageRev", create: "`project.create(ctx, fields)`", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    // Object.assign, into an update object or straight into the patch.
    {
      code: `const update = { name };
        Object.assign(update, { stage: { status: "noApp" } });
        await ctx.db.patch("projects", id, update);`,
      errors: [{ messageId: "patch", line: 3, data: { verb: "writes", via: " through `update`", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    {
      code: `await ctx.db.patch("projects", id, Object.assign({}, base, { stageRev: 0 }));`,
      errors: [{ messageId: "patch", data: { verb: "writes", via: "", key: "stageRev", what: "the project machine's rev", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    // A method taken off the db.
    {
      code: `const write = ctx.db.patch.bind(ctx.db); await write("versions", versionId, { build });`,
      errors: [{ messageId: "patch" }],
    },
    {
      code: `const write = ctx.db.replace; await write("tickets", id, ticket);`,
      errors: [{ messageId: "replace" }],
    },
    // A machine module isn't exempt: an effect gets the guarded db at
    // runtime, so writing another machine's state (or its own) would throw.
    // Links are `sends` on the transition.
    {
      code: `export const version = defineMachine(rules).implement({
        effects: {
          finish: async (ctx, { row, state }) => {
            await ctx.db.patch("projects", row.projectId, { stage: { status: "ready", current: row._id } });
            return { model: state.model, builtAt: Date.now() };
          },
        },
      });`,
      errors: [{ messageId: "patch", line: 4 }],
    },
  ],
});

// With types, as convex/ is linted: an ID's table, a db by its type, and
// whatever a spread or a value can carry.
const prelude = `
import type { GenericDatabaseWriter } from "convex/server";
import type { GenericId as Id } from "convex/values";
declare const ctx: { db: GenericDatabaseWriter<any> };
declare const projectId: Id<"projects">;
declare const versionId: Id<"versions">;
declare const accountId: Id<"accounts">;
type Project = { name: string; stage: { status: "noApp" } | { status: "ready"; current: Id<"versions"> }; stageRev: number };`;

typedTester.run("no-direct-state-writes, with types", rule, {
  valid: typed(prelude, [
    // The table comes from the ID's type, so the account's own fields are fine.
    `await ctx.db.patch(accountId, { credits: 50 });`,
    `declare const rename: { name: string }; await ctx.db.patch(projectId, { ...rename });`,
    // Not a db: no insert, query or get.
    `declare const api: { patch(id: string, value: object): Promise<void> }; await api.patch("x", { stage: 1 });`,
    // A loose value says nothing about its keys; the runtime guard has it.
    `declare const value: Record<string, unknown>; await ctx.db.patch(projectId, value);`,
  ]),
  invalid: typed(prelude, [
    // The brief's example again: now the ID's type names the table.
    {
      code: `declare const current: Id<"versions">;
        await ctx.db.patch(projectId, { stage: { status: "ready", current } });`,
      errors: [{ messageId: "patch", data: { verb: "writes", via: "", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } }],
    },
    // A typed update object, spread in or passed.
    {
      code: `declare const updates: Partial<Project>; await ctx.db.patch(projectId, { ...updates });`,
      errors: [
        { messageId: "patch", data: { verb: "can write", via: " through `...updates` (its type has it)", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } },
        { messageId: "patch", data: { verb: "can write", via: " through `...updates` (its type has it)", key: "stageRev", what: "the project machine's rev", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } },
      ],
    },
    {
      code: `declare function finishBuild(): { build: { status: "ready"; model: string; builtAt: number } };
        await ctx.db.patch(versionId, finishBuild());`,
      errors: [{ messageId: "patch", data: { verb: "can write", via: " (its type has it)", key: "build", what: "the version machine's state", table: "versions", send: "version.send(ctx, id, event)", module: "convex/version.ts" } }],
    },
    // A helper's parameter, by its type.
    {
      code: `async function save(id: Id<"projects">, fields: Partial<Project>) {
          await ctx.db.patch(id, fields);
        }`,
      errors: [
        { messageId: "patch", data: { verb: "can write", via: " (its type has it)", key: "stage", what: "the project machine's state", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } },
        { messageId: "patch", data: { verb: "can write", via: " (its type has it)", key: "stageRev", what: "the project machine's rev", table: "projects", send: "project.send(ctx, id, event)", module: "convex/project.ts" } },
      ],
    },
    // A db passed to a helper under any name, found by its type.
    {
      code: `async function save(writer: GenericDatabaseWriter<any>, id: Id<"projects">) {
          await writer.patch(id, { stage: { status: "noApp" } });
        }`,
      errors: [{ messageId: "patch" }],
    },
    // A replace through the older form, found by the ID's type.
    {
      code: `declare const project: Project; await ctx.db.replace(projectId, { ...project, name: "Renamed" });`,
      errors: [{ messageId: "replace" }],
    },
  ]),
});
