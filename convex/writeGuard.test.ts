import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { project } from "./project";
import { initConvexTest } from "./test.setup";

// App code can't change a machine's state without the machine, and a public
// endpoint can't send a server event. The types refuse both (types.check.ts);
// these check the runtime guards refuse what gets past them.

type Kind =
  | "patchState"
  | "patchName"
  | "patchStateLegacy"
  | "replaceProject"
  | "insertProject"
  | "insertVersion"
  | "patchVersionState"
  | "sendServerEvent";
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
  const t = initConvexTest();
  const accountId = await t.run((ctx) => ctx.db.insert("accounts", { name: "Mia", credits: 40 }));
  const projectId = await t.mutation(api.projects.createProject, { accountId, name: "Space cat game" });
  await t.mutation(api.projects.send, { projectId, event: { type: "CREATE" } });
  const row = () => t.run(async (ctx) => (await ctx.db.get("projects", projectId))!);
  return { t, projectId, row, attempt: (kind: Kind) => codeOf(t.mutation(write, { kind, projectId })) };
}

describe("the runtime guards", () => {
  test("writing a machine's state by hand throws, and nothing changes", async () => {
    const t = await setup();
    const before = await t.row();
    for (const kind of [
      "patchState",
      "patchStateLegacy",
      "replaceProject",
      "insertProject",
      "insertVersion",
      "patchVersionState",
    ] as const)
      expect(await t.attempt(kind), kind).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await t.row()).toEqual(before);
  });

  test("the app's own fields are still the app's", async () => {
    const t = await setup();
    expect(await t.attempt("patchName")).toBe("ok");
    expect(await t.row()).toMatchObject({ name: "Space dog game", state: { kind: "building" } });
  });

  test("a public endpoint can't send a server event", async () => {
    const t = await setup();
    expect(await t.attempt("sendServerEvent")).toBe("SERVER_EVENT");
    expect((await t.row()).state.kind).toBe("building");
  });

  test("an effect can't write a machine's state either, its own included", async () => {
    const t = await setup();
    await t.t.mutation(internal.projects.report, {
      versionId: ((await t.row()).state as { building: Id<"versions"> }).building,
      event: { type: "SUCCEEDED" },
    });
    vi.spyOn(project.implementation.effects, "startEdit").mockImplementationOnce(async (ctx, { id, state }) => {
      await ctx.db.patch("projects", id, { state: { kind: "noApp" } } as never);
      return { current: state.current, building: state.current };
    });
    const edit = { type: "EDIT", prompt: "Add lasers" } as const;
    expect(await codeOf(t.t.mutation(api.projects.send, { projectId: t.projectId, event: edit }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
    expect((await t.row()).state.kind).toBe("ready");
  });
});
