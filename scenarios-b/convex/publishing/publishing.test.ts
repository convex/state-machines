import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, historyOf, initConvexTest } from "../test.setup";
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
    for (const event of events) expect((await toRevision(revisionId, event)).status, event.type).toBe("done");
  };
  // EDIT hands back the revision it started.
  const edit = async () => (await toPost({ type: "EDIT" })).revisionId!;
  const stage = async () => (await t.run((ctx) => ctx.db.get("posts", postId)))!.state;
  const revisionRow = async (revisionId: Id<"revisions">) => (await t.run((ctx) => ctx.db.get("revisions", revisionId)))!;
  const kinds = async (...ids: Id<"revisions">[]) => Promise.all(ids.map(async (id) => (await revisionRow(id)).state.kind));
  const timers = (revisionId: Id<"revisions">) =>
    t.run((ctx) => ctx.runQuery(components.machineStore.timers.list, { machine: "revision", subject: revisionId }));
  return { t, postId, first, toPost, toRevision, steps, edit, stage, revisionRow, kinds, timers };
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
    expect((await p.revisionRow(p.first)).state).toEqual({ kind: "in_review", submittedAt: Date.now() });
    const result = await p.toRevision(p.first, PUBLISH);
    // One step, two machines: the revision told the post.
    expect(result).toMatchObject({ to: "published", sent: [{ machine: "post", event: "REVISION_PUBLISHED", to: "published" }] });
    expect(await p.stage()).toEqual({ kind: "published", live: p.first, publishedAt: Date.now() });
  });

  test("editing a live post starts a draft revision, which replaces the live one when it's published", async () => {
    const p = await published();
    const second = await p.edit();
    expect(await p.revisionRow(second)).toMatchObject({ number: 2, body: "First draft.", state: { kind: "draft" } });
    // Readers still see the first, and EDIT wrote nothing on the post.
    expect(await p.stage()).toMatchObject({ kind: "published", live: p.first });
    expect(await p.toPost({ type: "EDIT" })).toMatchObject({
      status: "rejected",
      reasons: ["A revision is already being written or reviewed."],
    });

    await p.t.mutation(api.publishing.functions.editRevision, { revisionId: second, title: "Hello", body: "Second." });
    await p.steps(second, SUBMIT, PUBLISH);
    // The post's effect told the live revision as it was before the step.
    expect(await p.stage()).toEqual({ kind: "published", live: second, publishedAt: Date.now() });
    expect(await p.kinds(p.first, second)).toEqual(["superseded", "published"]);
  });

  test("unpublishes and republishes the same revision", async () => {
    const p = await published();
    await p.toPost({ type: "UNPUBLISH" });
    expect(await p.stage()).toEqual({ kind: "unpublished", lastLive: p.first, unpublishedAt: Date.now() });
    await p.toPost({ type: "REPUBLISH" });
    expect(await p.stage()).toMatchObject({ kind: "published", live: p.first });
  });

  test("a revision published while the post is down supersedes the last live one", async () => {
    const p = await published();
    const second = await p.edit();
    await p.toPost({ type: "UNPUBLISH" });
    await p.steps(second, SUBMIT, PUBLISH);
    expect(await p.stage()).toMatchObject({ kind: "published", live: second });
    expect(await p.kinds(p.first, second)).toEqual(["superseded", "published"]);
  });

  test("can start again if its first revision was discarded", async () => {
    const p = await setup();
    await p.steps(p.first, { type: "DISCARD" });
    const second = await p.edit();
    expect(await p.revisionRow(second)).toMatchObject({ number: 2, state: { kind: "draft" } });
  });
});

describe("a scheduled publish", () => {
  test("publishes days ahead, and rescheduling moves the timer", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + 3 * DAY));
    expect((await p.revisionRow(second)).state).toEqual({ kind: "scheduled", publishAt: Date.now() + 3 * DAY });

    await advance(p.t, DAY);
    // Stays scheduled; the `at` timer follows the field.
    await p.steps(second, schedule(Date.now() + 4 * DAY));
    expect(await p.timers(second)).toMatchObject([{ event: "PUBLISH_DUE", dueAt: Date.now() + 4 * DAY }]);

    // Day 3, the old time: nothing.
    await advance(p.t, 2 * DAY);
    expect(await p.kinds(second)).toEqual(["scheduled"]);
    // Day 5, the new time.
    await advance(p.t, 2 * DAY);
    expect(await p.kinds(p.first, second)).toEqual(["superseded", "published"]);
    expect(await p.stage()).toMatchObject({ kind: "published", live: second });
    // The timer's step, on the record.
    expect((await historyOf(p.t, "revision", second))[0]).toMatchObject({ event: "PUBLISH_DUE", by: "timer", to: "published" });
  });

  test("no caller can send the timer's event, and a time in the past is refused", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + 2 * DAY));
    // v2's PUBLISH_DUE was a caller event with a guard to make it harmless.
    expect(await codeOf(p.toRevision(p.first, { type: "PUBLISH_DUE" } as never))).toMatch(/Validator error/);
    expect(await p.toRevision(p.first, schedule(Date.now() - 1))).toMatchObject({
      reasons: ["The publish time has to be in the future."],
    });
  });

  test("unscheduling cancels the timer", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + DAY), { type: "UNSCHEDULE" });
    expect(await p.timers(p.first)).toEqual([]);
    await advance(p.t, 2 * DAY);
    expect(await p.kinds(p.first)).toEqual(["in_review"]);
  });

  test("archiving the post withdraws a scheduled revision, and its timer with it", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    // v2 couldn't reach it: the revision said "scheduled" for good.
    expect(await p.toPost({ type: "ARCHIVE" })).toMatchObject({
      status: "done",
      to: "archived",
      sent: [{ machine: "revision", id: second, event: "POST_ARCHIVED", status: "done", to: "discarded" }],
    });
    expect(await p.timers(second)).toEqual([]);
    expect(await p.toRevision(second, PUBLISH)).toMatchObject({
      status: "rejected",
      reasons: ["Discarded is final. Nothing more can happen."],
    });
    await advance(p.t, 2 * DAY);
    expect(await p.kinds(p.first, second)).toEqual(["published", "discarded"]);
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
          value: { state: { kind: "published", publishedAt: 0 } },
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
