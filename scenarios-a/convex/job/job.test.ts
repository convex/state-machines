import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { publicCtx, serverCtx } from "../machines";
import { advance, errorOf, initConvexTest, timersOf } from "../test.setup";
import { BACKOFF_MS, HEARTBEAT_TIMEOUT_MS, job } from "./job";

// Scenario 5: an AI generation job queue. Workers are internal (Convex
// actions in a real app), so the tests call their endpoints directly. On fake
// time, with the real scheduler.

type Report = (typeof internal.job.jobs.report)["_args"]["event"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup() {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const ben = t.withIdentity({ subject: "ben" });
  const enqueue = (who: typeof ana, prompt = "a cat in a hat") => who.mutation(api.job.jobs.enqueue, { prompt });
  const claim = (workerId = "w1") => t.mutation(internal.job.jobs.claim, { workerId });
  const heartbeat = (jobId: Id<"jobs">, attempt: number) => t.mutation(internal.job.jobs.heartbeat, { jobId, attempt });
  const report = (jobId: Id<"jobs">, event: Report) => t.mutation(internal.job.jobs.report, { jobId, event });
  const state = (id: Id<"jobs">) => t.run(async (ctx) => (await ctx.db.get("jobs", id))!.state);
  const timers = (id: Id<"jobs">) => timersOf(t, "job", id);
  return { t, ana, ben, enqueue, claim, heartbeat, report, state, timers };
}

describe("one job", () => {
  test("claimed, kept alive by heartbeats, and finished", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    expect(await t.state(id)).toEqual({ kind: "queued", attempt: 1 });
    expect(await t.claim()).toEqual({ jobId: id, prompt: "a cat in a hat", attempt: 1 });

    // 100 seconds, over three timeouts' worth, and still running: each
    // heartbeat stays put and moves the deadline, and the timer with it.
    for (let beat = 0; beat < 5; beat++) {
      await advance(t.t, 20_000);
      expect(await t.heartbeat(id, 1)).toMatchObject({ status: "done", from: "running", to: "running" });
    }
    expect(await t.state(id)).toMatchObject({
      kind: "running",
      workerId: "w1",
      deadline: Date.now() + HEARTBEAT_TIMEOUT_MS,
    });
    expect(await t.timers(id)).toMatchObject([{ event: "STALLED", dueAt: Date.now() + HEARTBEAT_TIMEOUT_MS, attempt: 0 }]);
    // The cost is v2's: a cancelled scheduled job per heartbeat, and now a
    // component write too (timers.sync deletes the old timer and inserts the new).
    const jobs = await t.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(jobs.filter((item) => item.state.kind === "canceled")).toHaveLength(5);

    expect(await t.report(id, { type: "SUCCEEDED", attempt: 1, output: "a drawing of a cat in a hat" })).toMatchObject({
      to: "succeeded",
    });
    expect(await t.state(id)).toEqual({
      kind: "succeeded",
      attempt: 1,
      output: "a drawing of a cat in a hat",
      finishedAt: expect.any(Number),
    });
  });

  test("a failed run backs off 1, 4 and 16 seconds, and the fourth failure is final", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    for (const [index, backoff] of BACKOFF_MS.entries()) {
      const attempt = index + 1;
      expect(await t.claim()).toMatchObject({ jobId: id, attempt });
      const failedAt = Date.now();
      await t.report(id, { type: "FAILED", attempt, error: `rate limited ${attempt}` });
      // The timer is at the state's own `retryAt`.
      expect(await t.state(id)).toEqual({
        kind: "retrying",
        attempt: attempt + 1,
        lastError: `rate limited ${attempt}`,
        retryAt: failedAt + backoff,
      });
      expect(await t.timers(id)).toMatchObject([{ event: "RETRY_DUE", dueAt: failedAt + backoff }]);
      await advance(t.t, backoff - 200);
      expect((await t.state(id)).kind).toBe("retrying");
      await advance(t.t, 400);
      expect(await t.state(id)).toEqual({ kind: "queued", attempt: attempt + 1 });
    }
    expect(await t.claim()).toMatchObject({ attempt: 4 });
    expect(await t.report(id, { type: "FAILED", attempt: 4, error: "rate limited 4" })).toMatchObject({ to: "failed" });
    expect(await t.state(id)).toEqual({
      kind: "failed",
      attempts: 4,
      error: "rate limited 4",
      failedAt: expect.any(Number),
    });
  });

  test("a worker that goes quiet: the timeout retries the job, and the old worker's late report is refused", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    await t.claim("w1");
    await advance(t.t, HEARTBEAT_TIMEOUT_MS + 500);
    // The timeout chose to retry, in its own step: no `stalled` state, no follow-up.
    expect(await t.state(id)).toMatchObject({
      kind: "retrying",
      attempt: 2,
      lastError: "The worker stopped sending heartbeats.",
    });
    await advance(t.t, BACKOFF_MS[0] + 500);
    expect(await t.claim("w2")).toMatchObject({ jobId: id, attempt: 2 });

    // w1 wakes up. Its run is over, so it can't touch run 2.
    const late = await t.report(id, { type: "SUCCEEDED", attempt: 1, output: "stale" });
    expect(late).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["That report is from an earlier run of this job."],
    });
    expect(await t.heartbeat(id, 1)).toMatchObject({ status: "rejected", code: "guard_blocked" });
    expect(await t.report(id, { type: "SUCCEEDED", attempt: 2, output: "fresh" })).toMatchObject({ to: "succeeded" });
  });

  test("a worker that stalls every run: the fourth timeout gives up, by the timer's own choice", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await t.claim()).toMatchObject({ attempt });
      await advance(t.t, HEARTBEAT_TIMEOUT_MS + 500);
      if (attempt < 4) await advance(t.t, BACKOFF_MS[attempt - 1] + 500);
    }
    expect(await t.state(id)).toEqual({
      kind: "failed",
      attempts: 4,
      error: "The worker stopped sending heartbeats.",
      failedAt: expect.any(Number),
    });
  });

  test("the user can cancel her job, and only she can; the worker finds out when it next reports", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    await t.claim();
    expect(await t.ben.mutation(api.job.jobs.cancel, { jobId: id })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["Only the job's owner can cancel it."],
    });
    expect(await t.ana.mutation(api.job.jobs.cancel, { jobId: id })).toMatchObject({
      status: "done",
      from: "running",
      to: "cancelled",
    });
    expect(await t.report(id, { type: "SUCCEEDED", attempt: 1, output: "too late" })).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Cancelled is final. Nothing more can happen."],
    });
    // Leaving `running` dropped the heartbeat timeout.
    expect(await t.timers(id)).toEqual([]);
    await advance(t.t, HEARTBEAT_TIMEOUT_MS * 2);
    expect((await t.state(id)).kind).toBe("cancelled");
  });

  test("a worker's events are server events: a public endpoint that passed one through couldn't send it", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    await t.claim();
    // v2's first draft had public worker endpoints: anyone could finish a job.
    expect(
      await errorOf(
        t.ana.run((ctx) => job.send({ ...ctx, ...publicCtx(ctx) } as never, id, { type: "SUCCEEDED", attempt: 1, output: "x" })),
      ),
    ).toMatchObject({ code: "SERVER_EVENT" });
    expect((await t.state(id)).kind).toBe("running");
  });
});

describe("many jobs", () => {
  test("at most 3 running per user: a claim skips a user at the limit and takes the next user's job", async () => {
    const t = setup();
    const anas: Id<"jobs">[] = [];
    for (let index = 0; index < 4; index++) anas.push(await t.enqueue(t.ana, `ana ${index}`));
    const bens = await t.enqueue(t.ben, "ben 0");

    for (const [index, id] of anas.slice(0, 3).entries()) expect(await t.claim(`w${index}`)).toMatchObject({ jobId: id });
    // Ana's fourth is older than Ben's, but the guard counts her 3 running.
    expect(await t.claim("w3")).toMatchObject({ jobId: bens });
    expect(await t.claim("w4")).toBeNull();
    // START has a payload, so inspect needs one to try before it runs the guard.
    const steps = await t.ana.query(api.job.jobs.nextSteps, { jobId: anas[3] });
    expect(steps!.events.find((step) => step.event === "START")).toMatchObject({ allowed: "needs_input" });
    const tried = await t.t.run((ctx) => job.inspect(ctx, anas[3], [{ type: "START", workerId: "w4" }]));
    expect(tried!.events.find((step) => step.event === "START")).toMatchObject({
      allowed: false,
      code: "guard_blocked",
      reasons: ["3 of this user's jobs are already running."],
    });

    // One finishes, and her fourth can start.
    await t.report(anas[0], { type: "SUCCEEDED", attempt: 1, output: "done" });
    expect(await t.claim("w4")).toMatchObject({ jobId: anas[3] });
  });

  test("a send from any code backs off as long as the endpoint's would: the due time is the state's", async () => {
    // v2's dated timers ran on a helper each endpoint had to call; a direct
    // send backed off 2.5 seconds early. Here the timer is the machine's.
    const t = setup();
    const id = await t.enqueue(t.ana);
    await t.claim();
    await t.report(id, { type: "FAILED", attempt: 1, error: "boom" });
    await advance(t.t, BACKOFF_MS[0] + 500);
    await t.claim();
    const now = Date.now();
    await t.t.run((ctx) => job.send({ ...ctx, ...serverCtx(ctx) }, id, { type: "FAILED", attempt: 2, error: "boom" }));
    expect(await t.state(id)).toMatchObject({ kind: "retrying", retryAt: now + BACKOFF_MS[1] });
    expect(await t.timers(id)).toMatchObject([{ event: "RETRY_DUE", dueAt: now + BACKOFF_MS[1] }]);
    await advance(t.t, BACKOFF_MS[0] + 500);
    expect((await t.state(id)).kind).toBe("retrying");
    await advance(t.t, BACKOFF_MS[1] - BACKOFF_MS[0]);
    expect((await t.state(id)).kind).toBe("queued");
  });
});
