import { customMutation } from "convex-helpers/server/customFunctions";
import { internalMutationGeneric, type GenericDatabaseWriter, type MutationBuilder } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { DataModel } from "../_generated/dataModel";
// The public builder under a name v4's lint rule took for internal (Astra's repro).
import { mutation, mutation as internalMutationAlias } from "../functions";
import { machines } from "../machines";
import { project as projectMachine } from "../project";
import { throughInternal } from "../test.setup";
import { version } from "../version";

// Writes and calls app code shouldn't make, through the app's builders
// (convex/functions.ts), for writeGuard.test.ts and letsBuildIt.test.ts.
// Each is a compile error without the casts (types.check.ts proves that);
// these check the runtime refuses them anyway. Two dots in the name, so none
// of this deploys.

type Loose = Record<string, unknown>;
type Writer = {
  insert: (table: string, value: Loose) => Promise<string>;
  patch: (...args: unknown[]) => Promise<void>;
  replace: (...args: unknown[]) => Promise<void>;
  delete: (...args: unknown[]) => Promise<void>;
};
type Loosely = (...args: unknown[]) => Promise<unknown>;
const codeOf = (error: unknown) => (error instanceof ConvexError ? (error.data as { code: string }).code : String(error));

export const kinds = [
  "patchState",
  "patchName",
  "patchStateLegacy",
  "replaceProject",
  "insertProject",
  "insertVersion",
  "patchVersionState",
  "deleteProject",
  "deleteVersionLegacy",
  "insertTimer",
  "deleteHistory",
  "rawBySymbolFor",
  "rawByOwnSymbols",
  "sendServerEvent",
  "destructuredSend",
  "borrowBrand",
  "purgeFromPublic",
] as const;

export const write = mutation({
  args: { kind: v.union(...kinds.map((kind) => v.literal(kind))), projectId: v.id("projects") },
  handler: async (ctx, { kind, projectId }) => {
    const db = ctx.db as unknown as Writer;
    const project = await ctx.db.get("projects", projectId);
    if (!project) throw new Error("No project.");
    const { _id, _creationTime, ...fields } = project;
    void _id;
    void _creationTime;
    const building = project.state.kind === "building" ? project.state.building : (undefined as never);
    switch (kind) {
      case "patchState":
        return await db.patch("projects", projectId, { state: { kind: "deleted", deletedAt: 1 } });
      case "patchName":
        return await db.patch("projects", projectId, { name: "Space dog game" });
      case "patchStateLegacy":
        return await db.patch(projectId, { state: { kind: "noApp" } });
      case "replaceProject":
        return await db.replace("projects", projectId, { ...fields, name: "Renamed" });
      case "insertProject":
        await db.insert("projects", { ...fields, name: "Sneaky" });
        return;
      case "insertVersion":
        await db.insert("versions", {
          projectId,
          number: 9,
          purpose: "edit",
          request: "free app",
          cost: 0,
          state: { kind: "ready", model: "primary", builtAt: 1 },
        });
        return;
      case "patchVersionState":
        return await db.patch("versions", building, { state: { kind: "ready", model: "primary", builtAt: 1 } });
      // Deleting a building version would leave its project building forever.
      case "deleteProject":
        return await db.delete("projects", projectId);
      case "deleteVersionLegacy":
        return await db.delete(building);
      // The library's own tables.
      case "insertTimer":
        await db.insert("machineTimers", { machine: "version", subject: building, event: "TIMED_OUT", dueAt: 1 });
        return;
      case "deleteHistory": {
        const first = await ctx.db.query("machineHistory").first();
        return await db.delete("machineHistory", first?._id);
      }
      // v5 kept the raw db under a global symbol, and as an own property (Fable's and Muse's repro).
      case "rawBySymbolFor":
        return await (ctx.db as unknown as Record<symbol, Writer>)[Symbol.for("convex-machines.rawDb")].patch(projectId, { state: { kind: "noApp" } });
      case "rawByOwnSymbols": {
        const [hidden] = Object.getOwnPropertySymbols(ctx.db);
        return await (ctx.db as unknown as Record<symbol, Writer>)[hidden].patch(projectId, { state: { kind: "noApp" } });
      }
      // A public endpoint claiming the pipeline's report.
      case "sendServerEvent":
        await (version.send as Loosely)(ctx, building, { type: "SUCCEEDED" });
        return;
      // The same, by a method pulled off the machine: v4's lint rule missed this.
      case "destructuredSend": {
        const { send } = version;
        await (send as Loosely)(ctx, building, { type: "SUCCEEDED" });
        return;
      }
      // v6's catalog handed out the customization that adds the brand, and a public endpoint spread it into its ctx (Fable's repro).
      case "borrowBrand": {
        const { internal } = machines as unknown as { internal?: { input: (ctx: object) => { ctx: object } } };
        await (version.send as Loosely)({ ...ctx, ...internal?.input(ctx).ctx }, building, { type: "SUCCEEDED" });
        return;
      }
      case "purgeFromPublic":
        await (projectMachine.purge as Loosely)(ctx, projectId, { force: true });
        return;
    }
  },
});

// A public mutation that only looks internal by its builder's name.
export const renamed = internalMutationAlias({
  args: { versionId: v.id("versions") },
  handler: async (ctx, { versionId }) => {
    await (version.send as Loosely)(ctx, versionId, { type: "SUCCEEDED" });
  },
});

// Errors thrown before a step writes anything are ordinary errors: the
// handler catches them, and its own write commits (Fable's repro). An
// account's ID where a project's goes is NOT_FOUND; two sends at once, the
// second is CONCURRENT_SEND, and the first one's step stands.
export const catchesEarly = mutation({
  args: { projectId: v.id("projects"), name: v.string() },
  handler: async (ctx, { projectId, name }) => {
    await ctx.db.patch("projects", projectId, { name });
    const notFound = await projectMachine.send(ctx, (await ctx.db.query("accounts").first())?._id as never, { type: "DELETE" }).catch(codeOf);
    const both = await Promise.allSettled([projectMachine.send(ctx, projectId, { type: "BUILD" }), projectMachine.send(ctx, projectId, { type: "DELETE" })]);
    return { notFound, both: both.map((item) => (item.status === "fulfilled" ? item.value.status : codeOf(item.reason))) };
  },
});

// A builder like the app's internalMutation, whose db fails the `nth` write
// to `table`: a step that throws halfway (a crash, a limit), without
// touching the machines' code.
function faulty(db: GenericDatabaseWriter<DataModel>, table: string, nth: number) {
  let seen = 0;
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function" || !["insert", "patch", "replace", "delete"].includes(String(key))) return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => {
        if ((args[0] === table || target.normalizeId(table as never, String(args[0])) !== null) && ++seen === nth) throw new Error(`The ${table} write failed.`);
        return (value as (...rest: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
// The raw builder swaps the db, and the catalog's internalMutation runs the handler over it.
const failing = customMutation(internalMutationGeneric as MutationBuilder<DataModel, "internal">, {
  args: { table: v.string(), nth: v.number() },
  input: (ctx, { table, nth }) => ({ ctx: { db: faulty(ctx.db, table, nth) }, args: {} }),
});

// A project's event, sent as its owner would, and a version's report, each with one write failing.
export const sendFailing = failing({
  args: { projectId: v.id("projects"), event: projectMachine.events.owner },
  handler: (ctx, { projectId, event }) => throughInternal(machines, ctx, (inner) => projectMachine.send(inner, projectId, event)),
});
export const reportFailing = failing({
  args: { versionId: v.id("versions"), event: version.events.server },
  handler: (ctx, { versionId, event }) => throughInternal(machines, ctx, (inner) => version.send(inner, versionId, event)),
});
// Internal code that catches a machine step's error and carries on, as if
// the step had never happened. The step's writes before it threw would
// commit, so the builder fails the mutation anyway (Astra's repro).
export const catchesLate = failing({
  args: { versionId: v.id("versions") },
  handler: (ctx, { versionId }) =>
    throughInternal(machines, ctx, async (inner) => {
      try {
        return await version.send(inner, versionId, { type: "FAILED", error: "The model gave up" });
      } catch {
        return { status: "caught" as const };
      }
    }),
});
