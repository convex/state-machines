import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, initConvexTest } from "../test.setup";
import type { post } from "./post";
import type { revision } from "./revision";

// Scenario 8: a post (the parent) and its revisions (child rows), with a
// publish scheduled days ahead on convex-test's fake clock.

type PostEvent = Parameters<typeof post.send>[2];
type RevisionEvent = Parameters<typeof revision.send>[2];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const DAY = 24 * 60 * 60_000;
const SUBMIT = { type: "SUBMIT" } as const;
const PUBLISH = { type: "PUBLISH" } as const;
const schedule = (publishAt: number) => ({ type: "SCHEDULE", publishAt }) as const;

async function setup() {
  const t = initConvexTest();
  const { postId, revisionId: first } = await t.mutation(api.publishing.functions.createPost, {
    title: "Hello",
    slug: "hello",
    body: "First draft.",
  });
  const toPost = (event: PostEvent) => t.mutation(api.publishing.functions.sendToPost, { postId, event });
  const toRevision = (revisionId: Id<"revisions">, event: RevisionEvent) =>
    t.mutation(api.publishing.functions.sendToRevision, { revisionId, event });
  const steps = async (revisionId: Id<"revisions">, ...events: RevisionEvent[]) => {
    for (const event of events) expect((await toRevision(revisionId, event)).status, event.type).toBe("transitioned");
  };
  const stage = async () => (await t.run((ctx) => ctx.db.get("posts", postId)))!.stage;
  const revisionRow = async (revisionId: Id<"revisions">) => (await t.run((ctx) => ctx.db.get("revisions", revisionId)))!;
  const states = async (...ids: Id<"revisions">[]) => Promise.all(ids.map(async (id) => (await revisionRow(id)).state.status));
  const newest = async () =>
    (await t.run((ctx) =>
      ctx.db.query("revisions").withIndex("by_post", (q) => q.eq("postId", postId)).order("desc").first(),
    ))!._id;
  return { t, postId, first, toPost, toRevision, steps, stage, revisionRow, states, newest };
}

// The first revision, reviewed and published now.
async function published() {
  const p = await setup();
  await p.steps(p.first, SUBMIT, PUBLISH);
  return p;
}

describe("a post", () => {
  test("goes live when its first revision is reviewed and published", async () => {
    const p = await setup();
    await p.t.mutation(api.publishing.functions.editRevision, { revisionId: p.first, title: "Hello", body: "Better." });
    await p.steps(p.first, SUBMIT);
    expect((await p.revisionRow(p.first)).state).toEqual({ status: "in_review", submittedAt: Date.now() });
    const result = await p.toRevision(p.first, PUBLISH);
    // One step, two machines: the revision told the post.
    expect(result).toMatchObject({ to: "published", sent: [{ machine: "post", event: "REVISION_PUBLISHED", to: "published" }] });
    expect(await p.stage()).toEqual({ status: "published", live: p.first, publishedAt: Date.now() });
  });

  test("editing a live post starts a draft revision, which replaces the live one when it's published", async () => {
    const p = await published();
    expect((await p.toPost({ type: "EDIT" })).status).toBe("transitioned");
    const second = await p.newest();
    expect(await p.revisionRow(second)).toMatchObject({ number: 2, body: "First draft.", state: { status: "draft" } });
    // Readers still see the first.
    expect(await p.stage()).toMatchObject({ status: "published", live: p.first });
    expect(await p.toPost({ type: "EDIT" })).toMatchObject({
      status: "rejected",
      reasons: ["A revision is already being written or reviewed."],
    });

    await p.t.mutation(api.publishing.functions.editRevision, { revisionId: second, title: "Hello", body: "Second." });
    await p.steps(second, SUBMIT, PUBLISH);
    // The post's step sent SUPERSEDED via `stage.live` as it was before the step.
    expect(await p.stage()).toEqual({ status: "published", live: second, publishedAt: Date.now() });
    expect(await p.states(p.first, second)).toEqual(["superseded", "published"]);
  });

  test("unpublishes and republishes the same revision", async () => {
    const p = await published();
    await p.toPost({ type: "UNPUBLISH" });
    expect(await p.stage()).toEqual({ status: "unpublished", lastLive: p.first, unpublishedAt: Date.now() });
    await p.toPost({ type: "REPUBLISH" });
    expect(await p.stage()).toMatchObject({ status: "published", live: p.first });
  });

  test("a revision published while the post is down supersedes the last live one", async () => {
    const p = await published();
    await p.toPost({ type: "EDIT" });
    const second = await p.newest();
    await p.toPost({ type: "UNPUBLISH" });
    await p.steps(second, SUBMIT, PUBLISH);
    expect(await p.stage()).toMatchObject({ status: "published", live: second });
    expect(await p.states(p.first, second)).toEqual(["superseded", "published"]);
  });

  test("can start again if its first revision was discarded", async () => {
    const p = await setup();
    await p.steps(p.first, { type: "DISCARD" });
    expect((await p.toPost({ type: "EDIT" })).status).toBe("transitioned");
    expect(await p.revisionRow(await p.newest())).toMatchObject({ number: 2, state: { status: "draft" } });
  });
});

describe("a scheduled publish", () => {
  test("publishes days ahead, and rescheduling cancels the old job and arms a new one", async () => {
    const p = await published();
    await p.toPost({ type: "EDIT" });
    const second = await p.newest();
    await p.steps(second, SUBMIT, schedule(Date.now() + 3 * DAY));
    const first = (await p.revisionRow(second)).state;
    expect(first).toEqual({ status: "scheduled", publishAt: Date.now() + 3 * DAY, job: expect.any(String) });

    await advance(p.t, DAY);
    await p.steps(second, schedule(Date.now() + 4 * DAY));
    const job = await p.t.run(async (ctx) =>
      first.status === "scheduled" ? await ctx.db.system.get("_scheduled_functions", first.job) : null,
    );
    expect(job?.state.kind).toBe("canceled");

    // Day 3, the old time: nothing.
    await advance(p.t, 2 * DAY);
    expect(await p.states(second)).toEqual(["scheduled"]);
    // Day 5, the new time.
    await advance(p.t, 2 * DAY);
    expect(await p.states(p.first, second)).toEqual(["superseded", "published"]);
    expect(await p.stage()).toMatchObject({ status: "published", live: second });
  });

  test("refuses a delivery for a time that was changed, and a delivery that's early", async () => {
    const p = await setup();
    const at = Date.now() + 2 * DAY;
    await p.steps(p.first, SUBMIT, schedule(at), schedule(at + DAY));
    const late = await p.t.mutation(api.publishing.functions.sendToRevision, {
      revisionId: p.first,
      event: { type: "PUBLISH_DUE", publishAt: at },
    });
    expect(late).toMatchObject({ status: "rejected", reasons: ["This isn't the time it's scheduled for, or it isn't time yet."] });
    const early = await p.toRevision(p.first, { type: "PUBLISH_DUE", publishAt: at + DAY });
    expect(early.status).toBe("rejected");
    expect(await p.toRevision(p.first, schedule(Date.now() - 1))).toMatchObject({
      reasons: ["The publish time has to be in the future."],
    });
  });

  test("unscheduling cancels the job", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + DAY), { type: "UNSCHEDULE" });
    await advance(p.t, 2 * DAY);
    expect(await p.states(p.first)).toEqual(["in_review"]);
    const pending = await p.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(pending.map((job) => job.state.kind)).toEqual(["canceled"]);
  });

  test("archiving the post leaves a scheduled revision scheduled for good", async () => {
    const p = await published();
    await p.toPost({ type: "EDIT" });
    const second = await p.newest();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    await p.toPost({ type: "ARCHIVE" });
    expect(await p.toRevision(second, PUBLISH)).toMatchObject({ status: "rejected", reasons: ["The post is archived."] });
    // The job runs, its guard refuses, and nothing marks it: the post can't
    // tell a child it would have to find, and a hand-made timer has no
    // `stuck`. The revision says "scheduled" for a time that has passed.
    await advance(p.t, 2 * DAY);
    expect(await p.states(second)).toEqual(["scheduled"]);
  });
});

describe("the write guard", () => {
  test("refuses a reschedule by writing the state, but not an edit to live content", async () => {
    const p = await published();
    expect(
      await codeOf(
        p.t.mutation(patch, {
          table: "revisions",
          id: p.first,
          value: { state: { status: "published", publishedAt: 0 } },
        }),
      ),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // The endpoint refuses an edit to a published revision...
    expect(
      await codeOf(p.t.mutation(api.publishing.functions.editRevision, { revisionId: p.first, title: "Hi", body: "Oops" })),
    ).toBe("NOT_A_DRAFT");
    // ...but content is app data, so any other guarded mutation can change it.
    await p.t.mutation(patch, { table: "revisions", id: p.first, value: { body: "Changed live." } });
    expect((await p.revisionRow(p.first)).body).toBe("Changed live.");
  });
});
