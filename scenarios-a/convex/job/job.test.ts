import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, initConvexTest } from "../test.setup";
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
  const enqueue = (who: typeof ana, prompt = "a cat in a hat") =>
    who.mutation(api.job.jobs.enqueue, { prompt });
  const claim = (workerId = "w1") => t.mutation(internal.job.jobs.claim, { workerId });
  const heartbeat = (jobId: Id<"jobs">, attempt: number) =>
    t.mutation(internal.job.jobs.heartbeat, { jobId, attempt });
  const report = (jobId: Id<"jobs">, event: Report) => t.mutation(internal.job.jobs.report, { jobId, event });
  const run = (id: Id<"jobs">) => t.run(async (ctx) => (await ctx.db.get("jobs", id))!.run);
  return { t, ana, ben, enqueue, claim, heartbeat, report, run };
}

describe("one job", () => {
  test("claimed, kept alive by heartbeats, and finished", async () => {
    const t = setup();
    const id = await t.enqueue(t.ana);
    expect(await t.run(id)).toEqual({ status: "queued", attempt: 1 });
    expect(await t.claim()).toEqual({ jobId: id, prompt: "a cat in a hat", attempt: 1 });

    // 100 seconds, over three timeouts' worth, and still running: each
    // heartbeat re-enters `running`, which arms the timeout again.
    for (let beat = 0; beat < 5; beat++) {
      await advance(t.t, 20_000);
      expect(await t.heartbeat(id, 1)).toMatchObject({ status: "transitioned", from: "running", to: "running" });
    }
    expect(await t.run(id)).toMatchObject({
      status: "running",
      workerId: "w1",
      timer: { dueAt: Date.now() + HEARTBEAT_TIMEOUT_MS, attempt: 0 },
    });
    // The cost of that: a cancelled scheduled job per heartbeat.
    const jobs = await t.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(jobs.filter((item) => item.state.kind === "canceled")).toHaveLength(5);

    expect(await t.report(id, { type: "SUCCEEDED", attempt: 1, output: "a drawing of a cat in a hat" })).toMatchObject({ to: "succeeded" });
    expect(await t.run(id)).toEqual({
      status: "succeeded",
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
      // The timer sits at the state's own `retryAt` (lib/dueAt.ts), not at
      // the library's fixed `after.ms`.
      expect(await t.run(id)).toMatchObject({
        status: "retrying",
        attempt: attempt + 1,
        lastError: `rate limited ${attempt}`,
        retryAt: failedAt + backoff,
        timer: { dueAt: failedAt + backoff },
      });
      await advance(t.t, backoff - 200);
      expect((await t.run(id)).status).toBe("retrying");
      await advance(t.t, 400);
      expect(await t.run(id)).toEqual({ status: "queued", attempt: attempt + 1 });
    }
    expect(await t.claim()).toMatchObject({ attempt: 4 });
    expect(await t.report(id, { type: "FAILED", attempt: 4, error: "rate limited 4" })).toMatchObject({
      to: "failed",
    });
    expect(await t.run(id)).toEqual({
      status: "failed",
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
    // The timeout went to `stalled`, and its follow-up (RECOVER) chose to retry.
    expect(await t.run(id)).toMatchObject({
      status: "retrying",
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
    expect(await t.report(id, { type: "SUCCEEDED", attempt: 2, output: "fresh" })).toMatchObject({
      to: "succeeded",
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
      status: "transitioned",
      from: "running",
      to: "cancelled",
    });
    expect(await t.report(id, { type: "SUCCEEDED", attempt: 1, output: "too late" })).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Cancelled is final. Nothing more can happen."],
    });
    // Leaving `running` dropped the heartbeat timeout.
    await advance(t.t, HEARTBEAT_TIMEOUT_MS * 2);
    expect((await t.run(id)).status).toBe("cancelled");
  });
});

describe("many jobs", () => {
  test("at most 3 running per user: a claim skips a user at the limit and takes the next user's job", async () => {
    const t = setup();
    const anas: Id<"jobs">[] = [];
    for (let index = 0; index < 4; index++) anas.push(await t.enqueue(t.ana, `ana ${index}`));
    const bens = await t.enqueue(t.ben, "ben 0");

    for (const [index, id] of anas.slice(0, 3).entries())
      expect(await t.claim(`w${index}`)).toMatchObject({ jobId: id });
    // Ana's fourth is older than Ben's, but the guard counts her 3 running.
    expect(await t.claim("w3")).toMatchObject({ jobId: bens });
    expect(await t.claim("w4")).toBeNull();
    const steps = await t.ana.query(api.job.jobs.nextSteps, { jobId: anas[3] });
    expect(steps!.events.find((step) => step.event === "START")).toMatchObject({
      allowed: false,
      code: "guard_blocked",
      reasons: ["3 of this user's jobs are already running."],
    });

    // One finishes, and her fourth can start.
    await t.report(anas[0], { type: "SUCCEEDED", attempt: 1, output: "done" });
    expect(await t.claim("w4")).toMatchObject({ jobId: anas[3] });
  });

  test("a send that skips align leaves the backoff at the library's fixed 1 second", async () => {
    // The workaround's weak spot: it only runs where it's called. The
    // endpoints call it; a new endpoint that calls job.send directly won't.
    const t = setup();
    const id = await t.enqueue(t.ana);
    await t.claim();
    await t.report(id, { type: "FAILED", attempt: 1, error: "boom" });
    await advance(t.t, BACKOFF_MS[0] + 500);
    await t.claim();
    const now = Date.now();
    await t.t.run((ctx) => job.send(ctx, id, { type: "FAILED", attempt: 2, error: "boom" }));
    expect(await t.run(id)).toMatchObject({
      status: "retrying",
      retryAt: now + BACKOFF_MS[1],
      timer: { dueAt: now + BACKOFF_MS[0] },
    });
    await advance(t.t, BACKOFF_MS[0] + 500);
    expect((await t.run(id)).status).toBe("queued"); // 2.5 seconds early
  });
});
