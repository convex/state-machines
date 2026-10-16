import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { kinds } from "./fixtures/writes.fixture";
import { initConvexTest } from "./test.setup";

// App code can't change a machine's state, or delete its row, without the
// machine; can't reach the raw db, server events or purge from a public
// function; and can't swallow a machine step's error once it has written.
// The types refuse most of it (types.check.ts); these check the runtime
// refuses what gets past them, through the app's own builders.

type Kind = (typeof kinds)[number];
const write = makeFunctionReference<"mutation", { kind: Kind; projectId: Id<"projects"> }>("fixtures/writes.fixture:write");
const renamed = makeFunctionReference<"mutation", { versionId: Id<"versions"> }>("fixtures/writes.fixture:renamed");
const catchesEarly = makeFunctionReference<"mutation", { projectId: Id<"projects">; name: string }, { notFound: string; both: string[] }>(
  "fixtures/writes.fixture:catchesEarly",
);
const catchesLate = makeFunctionReference<"mutation", { versionId: Id<"versions">; table: string; nth: number }>("fixtures/writes.fixture:catchesLate");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (caught) {
    return caught instanceof ConvexError ? (caught.data as { code: string }).code : String(caught);
  }
}

async function setup(build = true) {
  const base = initConvexTest();
  await base.run((ctx) => ctx.db.insert("accounts", { subject: "mia", name: "Mia", credits: 40 }));
  const t = base.withIdentity({ subject: "mia" });
  const created = await t.mutation(api.projects.createProject, { name: "Space cat game" });
  const projectId = created.status === "done" ? created.id : (undefined as never);
  if (build) await t.mutation(api.projects.send, { projectId, event: { type: "BUILD" } });
  const row = () => base.run(async (ctx) => (await ctx.db.get("projects", projectId))!);
  const building = async () => ((await row()).state as { building: Id<"versions"> }).building;
  const credits = () => base.run(async (ctx) => (await ctx.db.query("accounts").first())!.credits);
  const tables = () => base.run(async (ctx) => [await ctx.db.query("versions").collect(), await ctx.db.query("machineTimers").collect(), await ctx.db.query("machineHistory").collect()]);
  return { t, base, projectId, row, building, credits, tables, attempt: (kind: Kind) => codeOf(t.mutation(write, { kind, projectId })) };
}

describe("the runtime guard", () => {
  test("writing a machine's state by hand, or deleting its row, throws, and nothing changes", async () => {
    const t = await setup();
    const before = { row: await t.row(), tables: await t.tables() };
    for (const kind of ["patchState", "patchStateLegacy", "replaceProject", "insertProject", "insertVersion", "patchVersionState", "deleteProject", "deleteVersionLegacy"] as const)
      expect(await t.attempt(kind), kind).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await t.row()).toEqual(before.row);
    expect(await t.tables()).toEqual(before.tables);
  });

  test("the library's own tables are the library's", async () => {
    const t = await setup();
    expect(await t.attempt("insertTimer")).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await t.attempt("deleteHistory")).toBe("STATE_WRITE_OUTSIDE_MACHINE");
  });

  test("the app's own fields are still the app's", async () => {
    const t = await setup();
    expect(await t.attempt("patchName")).toBe("ok");
    expect(await t.row()).toMatchObject({ name: "Space dog game", state: { kind: "building" } });
  });

  test("the raw db under the guarded one can't be reached, by a global symbol or by listing its symbols (Fable's and Muse's repro)", async () => {
    const t = await setup();
    // v5 kept it at Symbol.for("convex-machines.rawDb"), an own property of the guarded db.
    expect(await t.attempt("rawBySymbolFor")).toMatch(/TypeError/);
    expect(await t.attempt("rawByOwnSymbols")).toMatch(/TypeError/);
    expect((await t.row()).state.kind).toBe("building");
  });

  test("a public endpoint can't send a server event or purge: not by a method pulled off the machine, a renamed builder, or the catalog's brand", async () => {
    const t = await setup();
    expect(await t.attempt("sendServerEvent")).toBe("INTERNAL_ONLY");
    // v4's lint rule missed a method pulled off the machine...
    expect(await t.attempt("destructuredSend")).toBe("INTERNAL_ONLY");
    // ...and a public builder imported under the internal one's name.
    expect(await codeOf(t.t.mutation(renamed, { versionId: await t.building() }))).toBe("INTERNAL_ONLY");
    // v6's catalog exposed the customization that adds the brand, so any endpoint could borrow it (Fable's repro). Only the builder adds it now.
    expect(await t.attempt("borrowBrand")).toBe("INTERNAL_ONLY");
    expect(await t.attempt("purgeFromPublic")).toBe("INTERNAL_ONLY");
    expect((await t.row()).state.kind).toBe("building");
    expect((await t.tables())[0]).toMatchObject([{ state: { kind: "building" } }]);
  });
});

describe("a machine's error, caught by the handler", () => {
  test("once the step has written, it fails the mutation even if the handler catches it (Astra's repro)", async () => {
    const t = await setup();
    const versionId = await t.building();
    const before = await t.credits();
    // The refund is written, then the version's own state fails to: the handler's catch would commit the refund alone.
    expect(await codeOf(t.base.mutation(catchesLate, { versionId, table: "versions", nth: 1 }))).toContain("The versions write failed.");
    expect(await t.credits()).toBe(before);
    expect((await t.tables())[0]).toMatchObject([{ state: { kind: "building" } }]);
    expect((await t.row()).state.kind).toBe("building");
    // Without the failure, the same endpoint commits.
    expect(await t.base.mutation(catchesLate, { versionId, table: "versions", nth: 99 })).toEqual({ status: "done", from: "building", to: "failed", created: {} });
    expect(await t.credits()).toBe(before + 9);
  });

  test("before it has written, it's an ordinary error: the handler catches it, and the rest of the mutation commits (Fable's repro)", async () => {
    const t = await setup(false);
    // NOT_FOUND for an account's ID where a project's goes, and CONCURRENT_SEND for a second send while the first runs.
    expect(await t.t.mutation(catchesEarly, { projectId: t.projectId, name: "Space dog game" })).toEqual({ notFound: "NOT_FOUND", both: ["done", "CONCURRENT_SEND"] });
    expect(await t.row()).toMatchObject({ name: "Space dog game", state: { kind: "building" } });
    expect(await t.credits()).toBe(31);
  });
});
