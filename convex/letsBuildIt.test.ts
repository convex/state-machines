import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BUILD_COST, BUILD_TIMEOUT_MS, EDIT_COST } from "./lib/letsBuildIt";
import { defineMachines } from "./lib/machine";
import { machines } from "./machines";
import { project } from "./project";
import schema from "./schema";
import { advance, asInternal, initConvexTest } from "./test.setup";
import { version } from "./version";

// Let's Build It on two linked machines, on convex-test: a real scheduler
// and the library's real tables. v2's lifecycle and bug tests, for a project
// whose stage follows its versions, and the reviewers' reproductions.

type ProjectEvent = (typeof project)["events"]["owner"]["type"];
type Ctx = Parameters<Parameters<ReturnType<typeof initConvexTest>["run"]>[0]>[0];
const internalCtx = (ctx: Ctx) => asInternal(machines, ctx);
type VersionEvent = (typeof version)["events"]["server"]["type"];
const START = 40;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const BUILD = { type: "BUILD" } as const;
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
  const base = initConvexTest();
  const accountId = await base.run((ctx) => ctx.db.insert("accounts", { name: "Mia", credits: startCredits }));
  // Mia, signed in: the identity's subject is her account.
  const t = base.withIdentity({ subject: accountId });
  const created = await t.mutation(api.projects.createProject, { accountId, name: "Space cat game" });
  if (created.status !== "done") throw new Error("Not created.");
  const projectId = created.id;
  const send = (event: ProjectEvent) => t.mutation(api.projects.send, { projectId, event });
  const sendAll = async (...events: ProjectEvent[]) => {
    for (const event of events) expect((await send(event)).status, event.type).toBe("done");
  };
  const row = () => base.run(async (ctx) => (await ctx.db.get("projects", projectId))!);
  const state = async () => (await row()).state;
  const credits = () => base.run(async (ctx) => (await ctx.db.get("accounts", accountId))!.credits);
  const versions = () => base.run((ctx) => ctx.db.query("versions").withIndex("by_project", (q) => q.eq("projectId", projectId)).collect());
  // The version the project is building, the first or an edit.
  const building = async () => {
    const now = await state();
    if (now.kind !== "building" && now.kind !== "editing") throw new Error(`Not building: ${now.kind}`);
    return now.building;
  };
  const timersOf = (versionId: Id<"versions">) =>
    base.run(async (ctx) =>
      (await ctx.db.query("machineTimers").withIndex("by_subject", (q) => q.eq("subject", versionId).eq("machine", "version")).collect()).map(
        ({ event, dueAt, job }) => ({ event, dueAt, job }),
      ),
    );
  // The pipeline reporting on a version (the one building, by default), with a fresh report ID.
  const report = async (event: VersionEvent, versionId?: Id<"versions">, reportId: string = crypto.randomUUID()) =>
    base.mutation(internal.projects.report, { versionId: versionId ?? (await building()), event, reportId });
  const succeed = async () => expect((await report(SUCCEEDED)).status).toBe("done");
  const inspect = () => t.query(api.projects.nextSteps, { projectId });
  const historyOf = (machine: string, subject: string) =>
    base.run((ctx) => ctx.db.query("machineHistory").withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject)).collect());
  const history = () => historyOf("project", projectId);
  return { t, base, accountId, projectId, send, sendAll, row, state, credits, versions, building, timersOf, report, succeed, inspect, history, historyOf };
}

describe("the build lifecycle", () => {
  test("a build and an edit spend 9 and 5, and each row holds only its state's data", async () => {
    const t = await setup();
    expect((await t.row()).state).toEqual({ kind: "noApp" });

    await t.sendAll(BUILD);
    const [v1] = await t.versions();
    expect(await t.state()).toEqual({ kind: "building", building: v1._id });
    expect(v1.state).toEqual({ kind: "building", model: "primary" });
    // The watchdog's bookkeeping is the library's table, not the version's row.
    expect(await t.timersOf(v1._id)).toEqual([{ event: "TIMED_OUT", dueAt: Date.now() + BUILD_TIMEOUT_MS, job: expect.any(String) }]);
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

  test("a failed build refunds, the project hears which version it was, and RETRY builds a new one", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    expect(await t.report(failed("Out of tokens"))).toEqual({ status: "done", from: "building", to: "failed" });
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
    expect(await t.send(BUILD)).toMatchObject({ status: "rejected", code: "guard_blocked", reasons: [expect.stringContaining("A build costs 9 credits")] });
    expect(await t.credits()).toBe(BUILD_COST - 1);
    expect(await t.versions()).toHaveLength(0);
    const build = (await t.inspect())!.events.find((step) => step.event === "BUILD");
    expect(build).toMatchObject({ allowed: false, code: "guard_blocked" });
  });

  test("#635: every step inspect offers, send accepts; every one it refuses, send refuses", async () => {
    const t = await setup();
    type Walk = { send?: ProjectEvent; report?: VersionEvent };
    const walk: Walk[] = [{ send: BUILD }, { report: failed() }, { send: RETRY }, { report: SUCCEEDED }, { send: edit() }, { report: SUCCEEDED }];
    for (const next of walk) {
      // EDIT has a payload. Inspect tries the one the page would send, or answers without one.
      const inspection = (await t.inspect())!;
      const tried = (await t.t.run((ctx) => project.inspect(ctx, t.projectId, [edit()])))!;
      for (const step of tried.events) {
        const event = (step.event === "EDIT" ? edit() : { type: step.event }) as ProjectEvent;
        // Sent and then thrown away, so the walk isn't disturbed.
        const outcome = await t.t
          .run(async (ctx) => {
            const result = await project.send(ctx, t.projectId, event);
            throw new ConvexError({ thrownAway: result.status });
          })
          .catch((error: ConvexError<{ thrownAway: string }>) => error.data.thrownAway);
        expect(outcome, `${step.event} while ${tried.kind}`).toBe(step.allowed === true ? "done" : "rejected");
      }
      // Without a payload to try: EDIT's guard doesn't read the prompt, so inspect still answers.
      expect(inspection.events.find((step) => step.event === "EDIT")!.allowed).toBe(inspection.kind === "ready");
      if (next.send) await t.sendAll(next.send);
      else expect((await t.report(next.report!)).status).toBe("done");
    }
  });

  test("PROMOTE goes back to the previous working version; with none, the guard says why", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    expect(await t.send(PROMOTE)).toMatchObject({ status: "rejected", code: "guard_blocked", reasons: ["There's no earlier working version to go back to."] });
    await t.sendAll(edit());
    await t.succeed();
    await t.sendAll(PROMOTE);
    const [v1] = await t.versions();
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
  });

  test("PROMOTE finds the working version behind 101 failed edits: an index, not v3's scan of 100", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    for (let index = 0; index < 101; index++) {
      await t.sendAll(edit(`Edit ${index}`));
      await t.report(failed());
    }
    await t.sendAll(edit("The last one"));
    await t.succeed();
    await t.sendAll(PROMOTE);
    const [v1] = await t.versions();
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
  });
});

describe("the watchdog: the version's own timer, on the real scheduler", () => {
  test("#755: a build that times out is refunded once, its project hears of it, and a late success is refused", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    expect((await t.versions())[0].state).toEqual({ kind: "timedOut", model: "primary", refunded: BUILD_COST });
    expect(await t.state()).toEqual({ kind: "failed", lastBuild: v1 });
    expect(await t.credits()).toBe(START);
    expect(await t.report(SUCCEEDED, v1)).toMatchObject({ status: "rejected", code: "not_accepted", reasons: ["Timed out is final. Nothing more can happen."] });
    expect(await t.credits()).toBe(START);
    // The project's history says who told it.
    expect((await t.history()).at(-1)).toMatchObject({ event: "BUILD_FAILED", from: "building", to: "failed", by: `version:${v1}` });
  });

  test("an edit that times out is refunded, and the app is unchanged", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    await t.sendAll(edit());
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    const [v1, v2] = await t.versions();
    expect(v2.state).toMatchObject({ kind: "timedOut", refunded: EDIT_COST });
    expect(await t.state()).toEqual({ kind: "ready", current: v1._id });
    expect(await t.credits()).toBe(START - BUILD_COST);
  });

  test("TRY_FALLBACK keeps the same deadline and moves to the next model, until none are left", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    const deadline = await t.timersOf(v1);
    vi.advanceTimersByTime(5_000);
    expect((await t.report(FALLBACK)).status).toBe("done");
    expect((await t.versions())[0].state).toEqual({ kind: "building", model: "fallback" });
    expect(await t.timersOf(v1)).toEqual(deadline);
    expect((await t.report(FALLBACK)).status).toBe("done");
    expect(await t.report(FALLBACK)).toMatchObject({ status: "rejected", code: "guard_blocked", reasons: ["There's no other model left to try."] });
    expect((await t.versions())[0].state).toMatchObject({ model: "last-resort" });
    // Still the first deadline: 20 seconds from the start, not from the last fallback.
    await advance(t.base, BUILD_TIMEOUT_MS - 5_000 + 500);
    expect((await t.versions())[0].state.kind).toBe("timedOut");
  });

  test("a build that finishes cancels its timeout: no refund later", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const [{ job }] = await t.timersOf(await t.building());
    await t.succeed();
    expect((await t.base.run((ctx) => ctx.db.system.get(job)))!.state.kind).toBe("canceled");
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    expect(await t.credits()).toBe(START - BUILD_COST);
    expect((await t.state()).kind).toBe("ready");
  });

  test("a timeout whose refund throws is one failed delivery: the timer stays, inspect shows it, and rearmTimer delivers it", async () => {
    const t = await setup();
    const refundTimeout = version.implementation.effects.refundTimeout;
    const spy = vi.spyOn(version.implementation.effects, "refundTimeout").mockImplementationOnce(async (ctx, args) => {
      await refundTimeout(ctx, args); // writes the refund...
      throw new Error("payments service unavailable"); // ...then throws, so it all rolls back
    });
    await t.sendAll(BUILD);
    const v1 = await t.building();
    await advance(t.base, BUILD_TIMEOUT_MS + 5_000);
    // No retries: still building, nothing refunded, and the job is failed.
    expect((await t.versions())[0].state.kind).toBe("building");
    expect(await t.credits()).toBe(START - BUILD_COST);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await t.t.query(api.projects.versionSteps, { versionId: v1 })).toMatchObject({
      kind: "building",
      events: [],
      timers: [{ event: "TIMED_OUT", jobState: "failed" }],
    });
    // An operator finds it without knowing the row (Fable, Astra, Muse).
    expect(await t.base.query(internal.machines.overdueTimers, {})).toEqual([
      { machine: "version", id: v1, event: "TIMED_OUT", dueAt: expect.any(Number), jobState: "failed" },
    ]);
    // The operator retries it, now the payments service is back.
    await t.base.mutation(internal.machines.rearmTimer, { machine: "version", id: v1, event: "TIMED_OUT" });
    await advance(t.base, 100);
    expect((await t.versions())[0].state).toMatchObject({ kind: "timedOut", refunded: BUILD_COST });
    expect(await t.credits()).toBe(START); // refunded exactly once
    expect((await t.state()).kind).toBe("failed");
    expect(await t.timersOf(v1)).toEqual([]);
  });

  test("a failed timer goes with its state: the build can still end another way", async () => {
    const t = await setup();
    vi.spyOn(version.implementation.effects, "refundTimeout").mockRejectedValue(new Error("payments are down"));
    await t.sendAll(BUILD);
    const v1 = await t.building();
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    expect((await t.timersOf(v1)).length).toBe(1);
    vi.restoreAllMocks();
    expect((await t.report(failed())).status).toBe("done");
    expect(await t.timersOf(v1)).toEqual([]);
    expect(await t.credits()).toBe(START);
  });
});

describe("bugs from Let's Build It, refused by the machines", () => {
  test("#1162: deleting mid-build refunds, cancels the version and its timeout, and isn't told back", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    const [{ job }] = await t.timersOf(v1);
    expect(await t.send(DELETE)).toEqual({ status: "done", from: "building", to: "deleted" });
    expect(await t.state()).toEqual({ kind: "deleted", deletedAt: expect.any(Number) });
    // One link, project to version. CANCEL sends nothing back.
    expect((await t.historyOf("version", v1)).at(-1)).toMatchObject({ kind: "step", event: "CANCEL", from: "building", to: "cancelled", by: `project:${t.projectId}` });
    expect((await t.versions())[0].state).toEqual({ kind: "cancelled", refunded: BUILD_COST });
    expect(await t.credits()).toBe(START);
    expect((await t.base.run((ctx) => ctx.db.system.get(job)))!.state.kind).toBe("canceled");
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    expect(await t.credits()).toBe(START);
  });

  test("#1162: deleting mid-edit refunds the edit, and the working version stays", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    await t.sendAll(edit(), DELETE);
    expect(await t.credits()).toBe(START - BUILD_COST);
    const [v1, v2] = await t.versions();
    expect(v1.state.kind).toBe("ready");
    expect(v2.state).toEqual({ kind: "cancelled", refunded: EDIT_COST });
  });

  test("deleting a working app tells no version, and nothing is refunded", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    expect(await t.send(DELETE)).toEqual({ status: "done", from: "ready", to: "deleted" });
    expect(await t.credits()).toBe(START - BUILD_COST);
  });

  test("#1163: no edit before there's an app, and no charge for trying", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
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
    await t.sendAll(BUILD);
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
    await t.sendAll(BUILD);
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
    await t.sendAll(BUILD);
    const v1 = await t.building();
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    expect(await t.report(FALLBACK, v1)).toMatchObject({ status: "rejected", code: "not_accepted", reasons: ["Timed out is final. Nothing more can happen."] });
    expect((await t.versions())[0].state).toEqual({ kind: "timedOut", model: "primary", refunded: BUILD_COST });
  });

  test("a failure after success can't refund", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    await t.succeed();
    expect(await t.report(failed(), v1)).toMatchObject({ status: "rejected", code: "not_accepted" });
    expect(await t.credits()).toBe(START - BUILD_COST);
    expect((await t.versions())[0].state.kind).toBe("ready");
    expect(await t.state()).toEqual({ kind: "ready", current: v1 });
  });

  test("a version the project isn't building can't make itself current: the project refuses, and the version ends anyway", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    // A second building version, which no step of the project made (only a
    // raw write can: app code can't insert versions, or create one by BUILD).
    const stray = await t.base.run((ctx) =>
      ctx.db.insert("versions", { projectId: t.projectId, number: 7, purpose: "edit", request: "stray", cost: 0, state: { kind: "building", model: "primary" } }),
    );
    // Its ending is its own fact. The project's refusal (isItsBuild, by `from`) is recorded, not undone.
    expect(await t.report(SUCCEEDED, stray)).toEqual({ status: "done", from: "building", to: "ready" });
    expect(await t.state()).toEqual({ kind: "building", building: v1 });
    expect((await t.historyOf("version", stray)).at(-1)).toMatchObject({
      kind: "ignored",
      event: "SUCCEEDED",
      reasons: [`project ${t.projectId} refused BUILD_SUCCEEDED: That isn't the version this project is building.`],
    });
    await t.succeed();
    expect(await t.state()).toEqual({ kind: "ready", current: v1 });
  });

  test("a timeout refunds even when its project refuses to hear it (Astra's repro): the timer can't wedge", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    // The project moved on without its version (a raw write: through the machines it can't).
    await t.base.run((ctx) => ctx.db.patch("projects", t.projectId, { state: { kind: "noApp" } }));
    await advance(t.base, BUILD_TIMEOUT_MS + 1_000);
    expect((await t.versions())[0].state).toEqual({ kind: "timedOut", model: "primary", refunded: BUILD_COST });
    expect(await t.credits()).toBe(START);
    expect(await t.timersOf(v1)).toEqual([]);
    expect((await t.historyOf("version", v1)).at(-1)).toMatchObject({ kind: "ignored", event: "TIMED_OUT", by: "timer" });
  });

  test("purge can't wedge a project (Fable's repro): it refuses a building version, and forced, the project's DELETE ignores it's gone", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    const purge = (force: boolean) => t.base.run((ctx) => version.purge(internalCtx(ctx), v1, { force }));
    expect(await errorOf(purge(false))).toMatchObject({ code: "NOT_FINAL" });
    // An operator forces it: no refund, as nothing ended the build.
    await purge(true);
    expect(await t.versions()).toEqual([]);
    expect(await t.timersOf(v1)).toEqual([]);
    expect((await t.historyOf("version", v1)).at(-1)).toMatchObject({ kind: "purged", from: "building", by: "server", reasons: ["forced"] });
    // v4 rolled the DELETE back here, forever: CANCEL's receiver was gone.
    expect((await t.inspect())!.events.find((step) => step.event === "DELETE")).toMatchObject({ allowed: true });
    expect(await t.send(DELETE)).toEqual({ status: "done", from: "building", to: "deleted" });
    expect((await t.history()).at(-1)).toMatchObject({ kind: "ignored", event: "DELETE", reasons: [`version ${v1} refused CANCEL: No versions row ${v1}.`] });
  });

  test("a link whose targets aren't IDs of its receiver's table throws LINK_TARGET (Fable's repro), and nothing is half done", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const cancel = vi.spyOn(project.implementation.links["version.CANCEL"], "targets");
    // v4 took undefined as "no one", so the project was deleted and its version kept building, unrefunded.
    cancel.mockReturnValueOnce(undefined as never);
    expect(await errorOf(t.send(DELETE))).toMatchObject({ code: "LINK_TARGET" });
    cancel.mockReturnValueOnce(t.projectId as never);
    expect(await errorOf(t.send(DELETE))).toMatchObject({ code: "LINK_TARGET" });
    expect((await t.state()).kind).toBe("building");
    expect((await t.versions())[0].state.kind).toBe("building");
    expect(await t.credits()).toBe(START - BUILD_COST);
  });
});

describe("who may send what", () => {
  test("another kid can't touch Mia's project: refused with the role's reason before any guard, and inspect offers nothing", async () => {
    const t = await setup();
    const sam = await t.base.run((ctx) => ctx.db.insert("accounts", { name: "Sam", credits: 100 }));
    const asSam = t.base.withIdentity({ subject: sam });
    expect(await asSam.mutation(api.projects.send, { projectId: t.projectId, event: BUILD })).toEqual({
      status: "rejected",
      code: "not_allowed",
      reasons: ["Only the kid who owns this project can do that."],
    });
    expect(await t.credits()).toBe(START);
    expect(await asSam.run((ctx) => project.inspect(ctx, t.projectId))).toMatchObject({ kind: "noApp", events: [] });
    // Nor create one in her account.
    expect(await asSam.mutation(api.projects.createProject, { accountId: t.accountId, name: "Sneaky" })).toMatchObject({ status: "rejected", code: "not_allowed" });
    // Mia sees her events. CREATE only makes a project, so an existing one doesn't list it.
    expect((await t.inspect())!.events.map((step) => [step.event, step.allowed])).toEqual([
      ["BUILD", true],
      ["EDIT", false],
      ["RETRY", false],
      ["PROMOTE", false],
      ["DELETE", true],
    ]);
  });

  test("a role's check is for events: reads check ownership themselves, so another kid reads nothing", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    const asSam = t.base.withIdentity({ subject: await t.base.run((ctx) => ctx.db.insert("accounts", { name: "Sam", credits: 0 })) });
    expect(await asSam.query(api.projects.get, { projectId: t.projectId })).toBeNull();
    expect(await asSam.query(api.projects.nextSteps, { projectId: t.projectId })).toBeNull();
    expect(await asSam.query(api.projects.versionSteps, { versionId: v1 })).toBeNull();
    expect((await asSam.query(api.projects.history, { projectId: t.projectId, paginationOpts: { numItems: 10, cursor: null } })).page).toEqual([]);
    // Mia reads all of it.
    expect((await t.t.query(api.projects.get, { projectId: t.projectId }))!.versions).toHaveLength(1);
    expect((await t.t.query(api.projects.history, { projectId: t.projectId, paginationOpts: { numItems: 10, cursor: null } })).page).toHaveLength(2);
  });

  test("callers can't send what only a machine, a timer or the server can", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    const attempt = (machine: typeof project | typeof version, id: string, type: string) =>
      errorOf(t.t.run((ctx) => (machine.send as (...args: unknown[]) => Promise<unknown>)(ctx, id, { type })));
    expect(await attempt(project, t.projectId, "BUILD_SUCCEEDED")).toMatchObject({ code: "INVALID_EVENT" });
    expect(await attempt(version, v1, "CANCEL")).toMatchObject({ code: "INVALID_EVENT" });
    expect(await attempt(version, v1, "TIMED_OUT")).toMatchObject({ code: "INVALID_EVENT" });
    // The pipeline's reports are server events: only an internalMutation's ctx sends them.
    expect(await attempt(version, v1, "SUCCEEDED")).toMatchObject({
      code: "INTERNAL_ONLY",
      message: "SUCCEEDED is a server event: send it from an internalMutation built with machines.internal (convex/functions.ts).",
    });
    expect((await t.state()).kind).toBe("building");
  });

  test("a malformed ID, another table's ID and a malformed payload are refused cleanly", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    const sendAs = (id: string, event: object) => errorOf(t.t.run((ctx) => project.send(ctx, id as Id<"projects">, event as ProjectEvent)));
    expect(await sendAs("nonsense", BUILD)).toMatchObject({ code: "NOT_FOUND" });
    expect(await sendAs(v1, BUILD)).toMatchObject({ code: "NOT_FOUND", message: `No projects row ${v1}.` });
    expect(await sendAs(t.projectId, { type: "EDIT" })).toMatchObject({ code: "INVALID_EVENT" });
    expect(await sendAs(t.projectId, { type: "EDIT", prompt: 5 })).toMatchObject({ code: "INVALID_EVENT" });
    expect(await sendAs(t.projectId, { type: "DELETE", extra: true })).toMatchObject({ code: "INVALID_EVENT" });
    // A link's payload is checked too, and a wrong one rolls the whole step
    // back, though the link ignores refusals: a bad payload isn't a refusal.
    const cancel = project.implementation.links["version.CANCEL"] as { payload?: () => object };
    cancel.payload = () => ({ reason: "bogus" });
    try {
      expect(await errorOf(t.send(DELETE))).toMatchObject({ code: "INVALID_EVENT" });
    } finally {
      delete cancel.payload;
    }
    expect((await t.state()).kind).toBe("building");
    // And inspect checks what it's given as send does (Astra's repro: v4 said EDIT with a numeric prompt was allowed).
    expect(await errorOf(t.t.run((ctx) => project.inspect(ctx, t.projectId, [{ type: "EDIT", prompt: 123 } as never])))).toMatchObject({ code: "INVALID_EVENT" });
  });

  test("two sends on one ctx at once: the second throws CONCURRENT_SEND, instead of losing the first one's update", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    // v3 ran both: each read the project before either wrote it, so both
    // charged for an edit and the second overwrote the first's version.
    const settled = await t.t.run(async (ctx) =>
      (await Promise.allSettled([project.send(ctx, t.projectId, edit("one")), project.send(ctx, t.projectId, edit("two"))])).map((item) =>
        item.status === "fulfilled" ? item.value.status : (item.reason as ConvexError<{ code: string }>).data.code,
      ),
    );
    expect(settled).toEqual(["done", "CONCURRENT_SEND"]);
    expect(await t.versions()).toHaveLength(2);
    expect(await t.credits()).toBe(START - BUILD_COST - EDIT_COST);
    // In turn, the second is refused by the state the first left.
    await t.succeed();
    const results = await t.t.run(async (ctx) => [await project.send(ctx, t.projectId, edit("one")), await project.send(ctx, t.projectId, edit("two"))]);
    expect(results.map((result) => result.status)).toEqual(["done", "rejected"]);
  });
});

describe("transactions, links and guards", () => {
  test("the declared links line up across the two machines, and the catalog says everything that's wrong at once", () => {
    expect(machines.manifests.map((machine) => machine.name)).toEqual(["project", "version"]);
    let problems = "";
    try {
      defineMachines(schema, [project]);
    } catch (error) {
      problems = (error as Error).message;
    }
    expect(problems.split("\n")).toEqual(
      expect.arrayContaining([
        `- project noApp on BUILD creates "version", which isn't defined.`,
        `- project building on DELETE sends to "version", which isn't defined.`,
        `- project takes BUILD_SUCCEEDED from "version", which isn't a role or a defined machine.`,
        "- versions.state holds a state union, but no machine in the catalog is on it.",
        "- project is already in a catalog: an app has one, in convex/machines.ts.",
      ]),
    );
  });

  test("#753: a crash halfway through a step rolls back everything, in both machines", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const before = { row: await t.row(), versions: await t.versions() };
    // The project's half of a build succeeding runs, then the server "crashes".
    const useBuild = project.implementation.effects.useBuild;
    vi.spyOn(project.implementation.effects, "useBuild").mockImplementationOnce(async (ctx, args) => {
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
    const startBuild = project.implementation.effects.startBuild;
    vi.spyOn(project.implementation.effects, "startBuild").mockImplementationOnce(async (ctx, args) => {
      await startBuild(ctx, args);
      throw new Error("crashed halfway");
    });
    expect(await errorOf(t.send(BUILD))).toContain("crashed halfway");
    expect(await t.versions()).toEqual([]);
    expect(await t.credits()).toBe(START);
    expect(await t.row()).toMatchObject({ state: { kind: "noApp" }, nextNumber: 1 });
    expect(await t.base.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });

  test("an effect can only create what its transition declares, and can't send to a machine itself", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    await t.succeed();
    await t.sendAll(edit());
    await t.succeed();
    const effects = project.implementation.effects;
    // PROMOTE declares no `creates`.
    const fields = { projectId: t.projectId, number: 9, purpose: "edit", request: "sneaky", cost: 0 };
    vi.spyOn(effects, "useEarlierVersion").mockImplementationOnce(async (_ctx, { state, create }) => {
      await (create as unknown as (...args: unknown[]) => Promise<string>)(version, fields, BUILD);
      return state;
    });
    expect(await errorOf(t.send(PROMOTE))).toMatchObject({ code: "UNDECLARED_CREATE" });
    // EDIT declares a version born by BUILD, and only by BUILD.
    vi.spyOn(effects, "startEdit").mockImplementationOnce(async (_ctx, { state, create }) => {
      await (create as unknown as (...args: unknown[]) => Promise<string>)(version, fields, { type: "CANCEL" });
      return { kind: "editing", current: state.current, building: state.current };
    });
    expect(await errorOf(t.send(edit()))).toMatchObject({ code: "UNDECLARED_CREATE" });
    // Nor does it send from its effect: links are the transition's `sends`.
    const [v1] = await t.versions();
    vi.spyOn(effects, "useEarlierVersion").mockImplementationOnce(async (ctx, { state }) => {
      await (version.send as (...args: unknown[]) => Promise<unknown>)(ctx, v1._id, FALLBACK);
      return state;
    });
    expect(await errorOf(t.send(PROMOTE))).toMatchObject({ code: "CONCURRENT_SEND" });
    // BUILD declares `creates: "version"`: an effect that doesn't create one is refused too.
    vi.spyOn(effects, "startEdit").mockImplementationOnce(async (_ctx, { state }) => ({ kind: "editing", current: state.current, building: state.current }));
    expect(await errorOf(t.send(edit()))).toMatchObject({ code: "UNDECLARED_CREATE" });
    expect(await t.versions()).toHaveLength(2);
  });

  test("a guard can't write: its db has no write methods", async () => {
    const t = await setup();
    vi.spyOn(project.implementation.guards, "canAffordBuild").mockImplementationOnce(async (ctx) => {
      await (ctx.db as unknown as { insert: (table: string, value: object) => Promise<unknown> }).insert("accounts", { name: "sneaky", credits: 0 });
      return true;
    });
    expect(await errorOf(t.send(BUILD))).toMatch(/insert is not a function/);
  });

  test("a retried pipeline report runs once: duplicates stop at the boundary, by the pipeline's own ID", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    expect((await t.report(FALLBACK, v1, "report-1")).status).toBe("done");
    expect(await t.report(FALLBACK, v1, "report-1")).toEqual({ status: "duplicate" });
    // Without the boundary, a second TRY_FALLBACK would have skipped a model.
    expect((await t.versions())[0].state).toEqual({ kind: "building", model: "fallback" });
  });

  test("expectedState refuses a stale click", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const seen = await t.state();
    await t.succeed();
    // The page still shows "Building", but the build has finished: deleting now isn't what the kid saw.
    expect(await t.t.mutation(api.projects.send, { projectId: t.projectId, event: DELETE, expectedState: seen })).toEqual({ status: "stale" });
    expect((await t.state()).kind).toBe("ready");
    expect((await t.t.mutation(api.projects.send, { projectId: t.projectId, event: edit(), expectedState: await t.state() })).status).toBe("done");
  });

  test("history keeps every step, the ones its versions sent too, and who sent each", async () => {
    const t = await setup();
    await t.sendAll(BUILD);
    const v1 = await t.building();
    await t.succeed();
    await t.sendAll(edit("Add lasers"));
    expect((await t.history()).map(({ kind, event, from, to, by }) => [kind, event, from, to, by])).toEqual([
      ["step", "CREATE", "start", "noApp", "owner"],
      ["step", "BUILD", "noApp", "building", "owner"],
      ["step", "BUILD_SUCCEEDED", "building", "ready", `version:${v1}`],
      ["step", "EDIT", "ready", "editing", "owner"],
    ]);
  });

  test("the seed imports Mia's projects by the server's start event, and history says the server did", async () => {
    const t = initConvexTest();
    const seeded = (await t.mutation(internal.seed.seed, {}))!;
    const quiz = seeded.projects["Maths quiz"] as Id<"projects">;
    expect(await t.run(async (ctx) => (await ctx.db.get("projects", quiz))!.state)).toEqual({ kind: "noApp" });
    expect(
      await t.run((ctx) => ctx.db.query("machineHistory").withIndex("by_subject", (q) => q.eq("machine", "project").eq("subject", quiz)).collect()),
    ).toMatchObject([{ kind: "step", event: "IMPORT", from: "start", to: "noApp", by: "server" }]);
    // Building it is Mia's to do, with her identity.
    expect(await t.withIdentity({ subject: seeded.accountId }).mutation(api.projects.send, { projectId: quiz, event: BUILD })).toMatchObject({ status: "done" });
    expect(await t.mutation(internal.seed.seed, {})).toBeNull();
  });
});
