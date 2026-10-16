import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { kinds } from "./fixtures/writes.fixture";
import { project } from "./project";
import { initConvexTest } from "./test.setup";

// App code can't change a machine's state, or delete its row, without the
// machine. The types refuse both (types.check.ts); these check the runtime
// guard refuses what gets past them.

type Kind = (typeof kinds)[number];
const write = makeFunctionReference<"mutation", { kind: Kind; projectId: Id<"projects"> }>("fixtures/writes.fixture:write");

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

async function setup() {
  const base = initConvexTest();
  const accountId = await base.run((ctx) => ctx.db.insert("accounts", { name: "Mia", credits: 40 }));
  const t = base.withIdentity({ subject: accountId });
  const created = await t.mutation(api.projects.createProject, { accountId, name: "Space cat game" });
  const projectId = created.status === "done" ? created.id : (undefined as never);
  await t.mutation(api.projects.send, { projectId, event: { type: "BUILD" } });
  const row = () => base.run(async (ctx) => (await ctx.db.get("projects", projectId))!);
  const tables = () => base.run(async (ctx) => [await ctx.db.query("versions").collect(), await ctx.db.query("machineTimers").collect(), await ctx.db.query("machineHistory").collect()]);
  return { t, base, projectId, row, tables, attempt: (kind: Kind) => codeOf(t.mutation(write, { kind, projectId })) };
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

  test("a public endpoint can't send a server event", async () => {
    const t = await setup();
    expect(await t.attempt("sendServerEvent")).toBe("INVALID_EVENT");
    expect((await t.row()).state.kind).toBe("building");
  });

  test("an effect can't write a machine's state either, its own included", async () => {
    const t = await setup();
    const versionId = ((await t.row()).state as { building: Id<"versions"> }).building;
    await t.base.mutation(internal.projects.report, { versionId, event: { type: "SUCCEEDED" }, reportId: "r1" });
    vi.spyOn(project.implementation.effects, "startEdit").mockImplementationOnce(async (ctx, { id, state }) => {
      await ctx.db.patch("projects", id, { state: { kind: "noApp" } } as never);
      return { kind: "editing", current: state.current, building: state.current };
    });
    expect(await codeOf(t.t.mutation(api.projects.send, { projectId: t.projectId, event: { type: "EDIT", prompt: "Add lasers" } }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
    expect((await t.row()).state.kind).toBe("ready");
  });
});
