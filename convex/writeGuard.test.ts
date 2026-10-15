import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { project } from "./project";
import { initConvexTest } from "./test.setup";

// App code can't change a machine's state without the machine. The types
// refuse it (types.check.ts); these check the runtime guard under the app's
// `mutation` (convex/functions.ts) refuses what gets past them.

type Kind =
  | "patchStage"
  | "patchRev"
  | "patchName"
  | "patchStageLegacy"
  | "replaceSame"
  | "replaceStage"
  | "insertProject"
  | "insertVersion"
  | "patchVersionBuild";
const write = makeFunctionReference<"mutation", { kind: Kind; projectId: Id<"projects"> }>(
  "fixtures/writes.fixture:write",
);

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

describe("the runtime guard", () => {
  test("writing a machine's field by hand throws, and nothing changes", async () => {
    const t = await setup();
    const before = await t.row();
    for (const kind of [
      "patchStage",
      "patchRev",
      "patchStageLegacy",
      "replaceStage",
      "insertProject",
      "insertVersion",
      "patchVersionBuild",
    ] as const)
      expect(await t.attempt(kind), kind).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await t.row()).toEqual(before);
  });

  test("the app's own fields are still the app's", async () => {
    const t = await setup();
    expect(await t.attempt("patchName")).toBe("ok");
    // A replace that leaves the machine's fields as they are is fine too.
    expect(await t.attempt("replaceSame")).toBe("ok");
    expect(await t.row()).toMatchObject({ name: "Renamed", stage: { status: "building" } });
  });

  test("an effect can't write a machine's state either, its own included", async () => {
    const t = await setup();
    await t.t.mutation(api.projects.report, {
      versionId: ((await t.row()).stage as { building: Id<"versions"> }).building,
      event: { type: "SUCCEEDED" },
    });
    vi.spyOn(project.implementation.effects, "startEdit").mockImplementationOnce(
      async (ctx, { id, state }) => {
        await ctx.db.patch("projects", id, { stage: { status: "noApp" } });
        return { current: state.current, building: state.current };
      },
    );
    const edit = { type: "EDIT", prompt: "Add lasers" } as const;
    expect(await codeOf(t.t.mutation(api.projects.send, { projectId: t.projectId, event: edit }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
    expect((await t.row()).stage.status).toBe("ready");
  });
});
