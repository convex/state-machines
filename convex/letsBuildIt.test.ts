import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BUILD_COST, BUILD_TIMEOUT_MS, EDIT_COST } from "./lib/letsBuildIt";
import { checkLinks } from "./lib/machine";
import { project } from "./project";
import { advance, initConvexTest } from "./test.setup";
import { version } from "./version";

// Let's Build It on two linked machines, on convex-test: a real scheduler,
// real sub-transactions and the real machineStore component. v2's lifecycle
// and bug tests, for a project whose stage follows its versions.

type ProjectEvent = (typeof project)["publicEvents"]["type"];
type VersionEvent = (typeof version)["serverEvents"]["type"];
const START = 40;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const CREATE = { type: "CREATE" } as const;
const RETRY = { type: "RETRY" } as const;
const PROMOTE = { type: "PROMOTE" } as const;
const DELETE = { type: "DELETE" } as const;
const SUCCEEDED = { type: "SUCCEEDED" } as const;
const FALLBACK = { type: "TRY_FALLBACK" } as const;
const edit = (prompt = "Add lasers") => ({ type: "EDIT", prompt }) as const;
const failed = (error = "The model gave up") => ({ type: "FAILED", error }) as const;

// A ConvexError's data, or any other error's message.
async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (caught) {
    if (caught instanceof ConvexError) return caught.data as Record<string, unknown>;
    return caught instanceof Error ? caught.message : String(caught);
  }
  return "no error";
}

async function setup(startCredits = START) {
  const t = initConvexTest();
  const accountId = await t.run((ctx) => ctx.db.insert("accounts", { name: "Mia", credits: startCredits }));
  const projectId = await t.mutation(api.projects.createProject, { accountId, name: "Space cat game" });
  const send = (event: ProjectEvent, requestId?: string) => t.mutation(api.projects.send, { projectId, event, requestId });
  const sendAll = async (...events: ProjectEvent[]) => {
    for (const event of events) expect((await send(event)).status, event.type).toBe("done");
  };
  const row = () => t.run(async (ctx) => (await ctx.db.get("projects", projectId))!);
  const state = async () => (await row()).state;
  const credits = () => t.run(async (ctx) => (await ctx.db.get("accounts", accountId))!.credits);
  const versions = () =>
    t.run((ctx) =>
      ctx.db
        .query("versions")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .collect(),
    );
  // The version the project is building, the first or an edit.
  const building = async () => {
    const now = await state();
    if (now.kind !== "building" && now.kind !== "editing") throw new Error(`Not building: ${now.kind}`);
    return now.building;
  };
  const timersOf = (versionId: Id<"versions">) =>
    t.run((ctx) => ctx.runQuery(components.machineStore.timers.list, { machine: "version", subject: versionId }));
  // The pipeline reporting on a version (the one building, by default).
  const report = async (event: VersionEvent, versionId?: Id<"versions">) =>
    t.mutation(internal.projects.report, { versionId: versionId ?? (await building()), event });
  const succeed = async () => expect((await report(SUCCEEDED)).status).toBe("done");
  const inspect = () => t.query(api.projects.nextSteps, { projectId });
  // Oldest first. The component pages it newest first.
  const history = async () =>
    (
      await t.query(components.machineStore.history.list, {
        machine: "project",
        subject: projectId,
        paginationOpts: { numItems: 600, cursor: null },
      })
    ).page.reverse();
  return {
    t, accountId, projectId, send, sendAll, row, state, credits, versions, building, timersOf, report, succeed,
    inspect, history,
  };
}

describe("the build lifecycle", () => {
  test("a build and an edit spend 9 and 5, and each row holds only its state's data", async () => {
    const t = await setup();
    expect((await t.row()).state).toEqual({ kind: "noApp" });

    await t.sendAll(CREATE);
    const [v1] = await t.versions();
    expect(await t.state()).toEqual({ kind: "building", building: v1._id });
    expect(v1.state).toEqual({ kind: "building", model: "primary" });
    // The watchdog's bookkeeping is the component's, not the version's.
    expect(await t.timersOf(v1._id)).toEqual([
      { event: "TIMED_OUT", dueAt: Date.now() + BUILD_TIMEOUT_MS, job: expect.any(String), attempt: 0 },
    ]);
    expect(await t.credits()).toBe(START - BUILD_COST);

    await t.succeed();
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
    expect((await t.versions())[0].state).toEqual({ kind: "ready", model: "primary", builtAt: expect.any(Number) });
    expect(await t.timersOf(v1._id)).toEqual([]);

    await t.sendAll(edit("Make the cat purple"));
    const v2 = (await t.versions())[1];
    expect(await t.state()).toEqual({ kind: "editing", current: v1._id, building: v2._id });
    await t.succeed();
    expect(await t.state()).toEqual({ kind: "ready", current: v2._id });
    expect(await t.credits()).toBe(START - BUILD_COST - EDIT_COST);
    expect((await t.versions()).map((item) => [item.number, item.request, item.state.kind])).toEqual([
      [1, 'Make "Space cat game"', "ready"],
      [2, "Make the cat purple", "ready"],
    ]);
    // Nothing about the machine is on the row but its state.
    expect(Object.keys(await t.row()).sort()).toEqual(["_creationTime", "_id", "accountId", "name", "nextNumber", "state"]);
  });

  test("a failed build refunds, the project hears of it, and RETRY builds a new version", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    expect(await t.report(failed("Out of tokens"))).toMatchObject({
      status: "done",
      from: "building",
      to: "failed",
      sent: [{ machine: "project", id: t.projectId, event: "BUILD_FAILED", status: "done", to: "failed" }],
    });
    expect((await t.versions())[0].state).toEqual({ kind: "failed", model: "primary", error: "Out of tokens", refunded: BUILD_COST });
    expect(await t.state()).toEqual({ kind: "failed", lastBuild: v1 });
    expect(await t.credits()).toBe(START);

    await t.sendAll(RETRY);
    expect(await t.credits()).toBe(START - BUILD_COST);
    await t.succeed();
    const [, v2] = await t.versions();
    expect(await t.state()).toEqual({ kind: "ready", current: v2._id });
  });

  test("not enough credits: blocked with the guard's reason, nothing spent, and inspect agrees", async () => {
    const t = await setup(BUILD_COST - 1);
    expect(await t.send(CREATE)).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: [expect.stringContaining("A build costs 9 credits")],
    });
    expect(await t.credits()).toBe(BUILD_COST - 1);
    expect(await t.versions()).toHaveLength(0);
    const create = (await t.inspect())!.events.find((step) => step.event === "CREATE");
    expect(create).toMatchObject({ allowed: false, code: "guard_blocked" });
  });

  test("#635: every step inspect offers, send accepts; every one it refuses, send refuses", async () => {
    const t = await setup();
    type Walk = { send?: ProjectEvent; report?: VersionEvent };
    const walk: Walk[] = [
      { send: CREATE },
      { report: failed() },
      { send: RETRY },
      { report: SUCCEEDED },
      { send: edit() },
      { report: SUCCEEDED },
    ];
    for (const next of walk) {
      // EDIT has a payload, so inspect tries the one the page would send.
      const inspection = (await t.t.query(api.projects.nextSteps, { projectId: t.projectId }))!;
      const tried = await t.t.run((ctx) => project.inspect(ctx, t.projectId, [edit()]));
      for (const step of tried!.events) {
        const event = (step.event === "EDIT" ? edit() : { type: step.event }) as ProjectEvent;
        // Sent and then thrown away, so the walk isn't disturbed.
        const outcome = await t.t
          .run(async (ctx) => {
            const result = await project.send(ctx, t.projectId, event);
            throw new ConvexError({ thrownAway: result.status });
          })
          .catch((error: ConvexError<{ thrownAway: string }>) => error.data.thrownAway);
        expect(outcome, `${step.event} while ${tried!.kind}`).toBe(step.allowed === true ? "done" : "rejected");
      }
      // Without a payload to try, EDIT says it needs one when it's possible here.
      expect(inspection.events.find((step) => step.event === "EDIT")!.allowed).toBe(
        inspection.kind === "ready" ? "needs_input" : false,
      );
      if (next.send) await t.sendAll(next.send);
      else expect((await t.report(next.report!)).status).toBe("done");
    }
  });

  test("PROMOTE goes back to the previous working version; with none, the guard says why", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    expect(await t.send(PROMOTE)).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["There's no earlier working version to go back to."],
    });
    await t.sendAll(edit());
    await t.succeed();
    await t.sendAll(PROMOTE);
    const [v1] = await t.versions();
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
  });
});

describe("the watchdog: the version's own timer, on the real scheduler", () => {
  test("#755: a build that times out is refunded once, its project hears of it, and a late success is refused", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    await advance(t.t, BUILD_TIMEOUT_MS + 1_000);
    expect((await t.versions())[0].state).toEqual({ kind: "timedOut", model: "primary", refunded: BUILD_COST });
    expect(await t.state()).toEqual({ kind: "failed", lastBuild: v1 });
    expect(await t.credits()).toBe(START);
    expect(await t.report(SUCCEEDED, v1)).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Timed out is final. Nothing more can happen."],
    });
    expect(await t.credits()).toBe(START);
    // The project's history says who told it.
    expect((await t.history()).at(-1)).toMatchObject({ event: "BUILD_FAILED", from: "building", to: "failed", by: `version:${v1}` });
  });

  test("an edit that times out is refunded, and the app is unchanged", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    await t.sendAll(edit());
    await advance(t.t, BUILD_TIMEOUT_MS + 1_000);
    const [v1, v2] = await t.versions();
    expect(v2.state).toMatchObject({ kind: "timedOut", refunded: EDIT_COST });
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
    expect(await t.credits()).toBe(START - BUILD_COST);
  });

  test("TRY_FALLBACK keeps the same deadline and moves to the next model, until none are left", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    const deadline = await t.timersOf(v1);
    vi.advanceTimersByTime(5_000);
    expect((await t.report(FALLBACK)).status).toBe("done");
    expect((await t.versions())[0].state).toEqual({ kind: "building", model: "fallback" });
    expect(await t.timersOf(v1)).toEqual(deadline);
    expect((await t.report(FALLBACK)).status).toBe("done");
    expect(await t.report(FALLBACK)).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["There's no other model left to try."],
    });
    expect((await t.versions())[0].state).toMatchObject({ model: "last-resort" });
    // Still the first deadline: 20 seconds from the start, not from the last fallback.
    await advance(t.t, BUILD_TIMEOUT_MS - 5_000 + 500);
    expect((await t.versions())[0].state.kind).toBe("timedOut");
  });

  test("a build that finishes cancels its timeout: no refund later", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const [{ job }] = await t.timersOf(await t.building());
    await t.succeed();
    const scheduled = await t.t.run((ctx) => ctx.db.system.get(job as Id<"_scheduled_functions">));
    expect(scheduled!.state.kind).toBe("canceled");
    await advance(t.t, BUILD_TIMEOUT_MS + 1_000);
    expect(await t.credits()).toBe(START - BUILD_COST);
    expect((await t.state()).kind).toBe("ready");
  });

  test("a refund that throws on timeout rolls back, is retried with backoff, and refunds once", async () => {
    const t = await setup();
    const effects = version.implementation.effects;
    const refund = effects.refundTimeout;
    let calls = 0;
    vi.spyOn(effects, "refundTimeout").mockImplementation(async (ctx, args) => {
      const data = await refund(ctx, args); // writes the refund...
      if (++calls <= 2) throw new Error("payments service unavailable"); // ...then throws
      return data;
    });
    await t.sendAll(CREATE);
    const v1 = await t.building();
    await advance(t.t, BUILD_TIMEOUT_MS + 300);
    expect((await t.versions())[0].state.kind).toBe("building");
    expect(await t.timersOf(v1)).toMatchObject([{ event: "TIMED_OUT", attempt: 1, error: "payments service unavailable" }]);
    expect(await t.credits()).toBe(START - BUILD_COST);
    await advance(t.t, 1_000 + 2_000 + 500); // backoff 1 s, then 2 s
    expect((await t.versions())[0].state).toMatchObject({ kind: "timedOut", refunded: BUILD_COST });
    expect(await t.credits()).toBe(START); // refunded exactly once
    expect((await t.state()).kind).toBe("failed");
  });

  test("a timer that keeps failing is stuck, and inspect says so", async () => {
    const t = await setup();
    vi.spyOn(version.implementation.effects, "refundTimeout").mockRejectedValue(new Error("payments are down"));
    await t.sendAll(CREATE);
    const v1 = await t.building();
    await advance(t.t, BUILD_TIMEOUT_MS + 1_000 + 2_000 + 4_000 + 8_000 + 1_000);
    expect(await t.t.query(api.projects.versionSteps, { versionId: v1 })).toMatchObject({
      kind: "building",
      timers: [{ event: "TIMED_OUT", attempt: 5, error: "payments are down", stuck: true }],
    });
    // Leaving the state clears it: the build can still end another way.
    vi.restoreAllMocks();
    expect((await t.report(failed())).status).toBe("done");
    expect(await t.timersOf(v1)).toEqual([]);
  });
});

describe("bugs from Let's Build It, refused by the machines", () => {
  test("#1162: deleting mid-build refunds, cancels the version and its timeout, and isn't told back", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    const [{ job }] = await t.timersOf(v1);
    const result = await t.send(DELETE);
    // One link, project to version. CANCEL sends nothing back.
    expect(result).toMatchObject({
      status: "done",
      to: "deleted",
      sent: [{ machine: "version", id: v1, event: "CANCEL", status: "done", to: "cancelled" }],
    });
    expect(result.status === "done" && result.sent).toHaveLength(1);
    expect(await t.state()).toEqual({ kind: "deleted", deletedAt: expect.any(Number) });
    expect((await t.versions())[0].state).toEqual({ kind: "cancelled", refunded: BUILD_COST });
    expect(await t.credits()).toBe(START);
    const scheduled = await t.t.run((ctx) => ctx.db.system.get(job as Id<"_scheduled_functions">));
    expect(scheduled!.state.kind).toBe("canceled");
    await advance(t.t, BUILD_TIMEOUT_MS + 1_000);
    expect(await t.credits()).toBe(START);
  });

  test("#1162: deleting mid-edit refunds the edit (editing's own DELETE wins over the group's)", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    await t.sendAll(edit(), DELETE);
    expect(await t.credits()).toBe(START - BUILD_COST);
    const [v1, v2] = await t.versions();
    expect(v1.state.kind).toBe("ready");
    expect(v2.state).toEqual({ kind: "cancelled", refunded: EDIT_COST });
  });

  test("deleting a working app uses the group's DELETE, and nothing is refunded", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    expect(await t.send(DELETE)).toMatchObject({ status: "done", from: "ready", to: "deleted", sent: [] });
    expect(await t.credits()).toBe(START - BUILD_COST);
  });

  test("#1163: no edit before there's an app, and no charge for trying", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    expect(await t.send(edit())).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: [`"Edit it" isn't possible while Building. It's possible from Ready.`],
    });
    await t.report(failed());
    expect((await t.send(edit())).status).toBe("rejected");
    expect(await t.credits()).toBe(START);
    expect(await t.versions()).toHaveLength(1);
  });

  test("#884: a second edit while one is building is refused and not charged", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    await t.sendAll(edit());
    expect(await t.send(edit("Add a boss level"))).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: [`"Edit it" isn't possible while Editing. It's possible from Ready.`],
    });
    expect(await t.credits()).toBe(START - BUILD_COST - EDIT_COST);
    expect(await t.versions()).toHaveLength(2);
  });

  test("#1164: no switching versions mid-edit, so the edit can't undo it", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    await t.sendAll(edit());
    expect(await t.send(PROMOTE)).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: [`"Use the previous version" isn't possible while Editing. It's possible from Ready.`],
    });
    await t.succeed();
    await t.sendAll(PROMOTE);
    const [v1] = await t.versions();
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
  });

  test("no fallback model after a timeout", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    await advance(t.t, BUILD_TIMEOUT_MS + 1_000);
    expect(await t.report(FALLBACK, v1)).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Timed out is final. Nothing more can happen."],
    });
    expect((await t.versions())[0].state).toEqual({ kind: "timedOut", model: "primary", refunded: BUILD_COST });
  });

  test("a failure after success can't refund", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    await t.succeed();
    expect(await t.report(failed(), v1)).toMatchObject({ status: "rejected", code: "not_accepted" });
    expect(await t.credits()).toBe(START - BUILD_COST);
    expect((await t.versions())[0].state.kind).toBe("ready");
    expect(await t.state()).toEqual({ kind: "ready", current: v1 });
  });
});

describe("transactions, links and guards", () => {
  test("the declared links line up across the two machines", () => {
    expect(checkLinks([project.manifest, version.manifest])).toEqual([]);
    // A version that told its project about an event the project doesn't receive.
    const wrong = structuredClone(version.manifest);
    wrong.transitions.find((item) => item.event === "SUCCEEDED")!.sends = ["project.BUILD_DONE"];
    expect(checkLinks([project.manifest, wrong])).toEqual([
      "project receives BUILD_SUCCEEDED from version, which never sends it.",
      "version building on SUCCEEDED sends BUILD_DONE to project, which doesn't receive it from version.",
    ]);
  });

  test("#753: a crash halfway through a step rolls back everything, in both machines", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const before = { row: await t.row(), versions: await t.versions() };
    // The project's half of a build succeeding writes, then the server "crashes".
    const effects = project.implementation.effects;
    const useBuild = effects.useBuild;
    vi.spyOn(effects, "useBuild").mockImplementationOnce(async (ctx, args) => {
      await useBuild(ctx, args);
      throw new Error("crashed halfway");
    });
    expect(await errorOf(t.report(SUCCEEDED))).toContain("crashed halfway");
    // The version's own step, which committed nothing on its own, rolled back too.
    expect(await t.row()).toEqual(before.row);
    expect(await t.versions()).toEqual(before.versions);
    await t.succeed();
    expect((await t.state()).kind).toBe("ready");
  });

  test("#753: a crash after the version is created leaves no version, no charge and no timer", async () => {
    const t = await setup();
    const effects = project.implementation.effects;
    const startBuild = effects.startBuild;
    vi.spyOn(effects, "startBuild").mockImplementationOnce(async (ctx, args) => {
      await startBuild(ctx, args);
      throw new Error("crashed halfway");
    });
    expect(await errorOf(t.send(CREATE))).toContain("crashed halfway");
    expect(await t.versions()).toEqual([]);
    expect(await t.credits()).toBe(START);
    expect(await t.row()).toMatchObject({ state: { kind: "noApp" }, nextNumber: 1 });
    expect(await t.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  test("callers can't send what only a machine, a timer or the server can", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const v1 = await t.building();
    const attempt = (machine: typeof project | typeof version, id: string, type: string) =>
      errorOf(t.t.run((ctx) => (machine.send as (...args: unknown[]) => Promise<unknown>)(ctx, id, { type })));
    expect(await attempt(project, t.projectId, "BUILD_SUCCEEDED")).toMatchObject({ code: "INVALID_EVENT" });
    expect(await attempt(version, v1, "CANCEL")).toMatchObject({ code: "INVALID_EVENT" });
    expect(await attempt(version, v1, "TIMED_OUT")).toMatchObject({ code: "INVALID_EVENT" });
    // The pipeline's reports are server events: a public mutation's ctx can't send them.
    expect(await attempt(version, v1, "SUCCEEDED")).toMatchObject({ code: "SERVER_EVENT" });
    expect((await t.state()).kind).toBe("building");
  });

  test("links are declared or refused: an effect can't create or tell another machine itself", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    await t.sendAll(edit());
    await t.succeed();
    const effects = project.implementation.effects;
    // PROMOTE declares no `creates`.
    vi.spyOn(effects, "useEarlierVersion").mockImplementationOnce(async (ctx, { row, state }) => {
      await version.create(ctx, {
        projectId: row._id,
        number: 9,
        purpose: "edit",
        request: "sneaky",
        cost: 0,
        state: { kind: "building", model: "primary" },
      });
      return { current: state.current };
    });
    expect(await errorOf(t.send(PROMOTE))).toMatchObject({ code: "UNDECLARED_CREATE" });
    // Nor does it send from its effect directly: links go through its `send`, declared.
    const [v1] = await t.versions();
    vi.spyOn(effects, "useEarlierVersion").mockImplementationOnce(async (ctx, { state }) => {
      await version.send(ctx as never, v1._id, FALLBACK as never);
      return { current: state.current };
    });
    expect(await errorOf(t.send(PROMOTE))).toMatchObject({ code: "SEND_IN_EFFECT" });
    expect(await t.versions()).toHaveLength(2);
  });

  test("a guard can't write: its db has no write methods", async () => {
    const t = await setup();
    vi.spyOn(project.implementation.guards, "canAffordBuild").mockImplementationOnce(async (ctx) => {
      await (ctx.db as unknown as { insert: (table: string, value: object) => Promise<unknown> }).insert("accounts", {
        name: "sneaky",
        credits: 0,
      });
      return true;
    });
    expect(await errorOf(t.send(CREATE))).toMatch(/insert is not a function/);
  });

  test("a retry with the same request ID runs once; reusing it for another event throws", async () => {
    const t = await setup();
    expect(await t.send(CREATE, "req-1")).toMatchObject({ status: "done", to: "building" });
    expect(await t.send(CREATE, "req-1")).toEqual({ status: "duplicate", from: "noApp", to: "building" });
    expect(await t.credits()).toBe(START - BUILD_COST);
    expect(await t.versions()).toHaveLength(1);
    expect(await errorOf(t.send(DELETE, "req-1"))).toMatchObject({ code: "REQUEST_ID_REUSED" });
  });

  test("expectedState refuses a stale click", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const seen = await t.state();
    await t.succeed();
    // The page still shows "Building", but the build has finished: deleting now isn't what the kid saw.
    expect(
      await t.t.mutation(api.projects.send, { projectId: t.projectId, event: DELETE, expectedState: seen }),
    ).toEqual({ status: "stale" });
    expect((await t.state()).kind).toBe("ready");
    expect(
      (await t.t.mutation(api.projects.send, { projectId: t.projectId, event: edit(), expectedState: await t.state() }))
        .status,
    ).toBe("done");
  });

  test("history keeps the project's steps, the ones its versions sent too, and only the payload it chose", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    await t.succeed();
    await t.sendAll(edit("Add lasers"));
    const rows = await t.history();
    expect(rows.map((item) => [item.event, item.from, item.to, item.by?.split(":")[0]])).toEqual([
      ["CREATE", "noApp", "building", undefined],
      ["BUILD_SUCCEEDED", "building", "ready", "version"],
      ["EDIT", "ready", "editing", undefined],
    ]);
    expect(rows.map((item) => item.payload)).toEqual([undefined, undefined, { prompt: "Add lasers" }]);
  });

  test("inspect shows the version's timer, and what each event would do", async () => {
    const t = await setup();
    await t.sendAll(CREATE);
    const inspection = await t.t.query(api.projects.versionSteps, { versionId: await t.building() });
    expect(inspection).toMatchObject({
      kind: "building",
      timers: [{ event: "TIMED_OUT", dueAt: Date.now() + BUILD_TIMEOUT_MS, attempt: 0, stuck: false }],
      events: [
        { event: "SUCCEEDED", caller: "server", allowed: true, to: "ready" },
        { event: "FAILED", caller: "server", allowed: "needs_input", to: "failed" },
        { event: "TRY_FALLBACK", caller: "server", allowed: true, to: null },
      ],
    });
  });
});
