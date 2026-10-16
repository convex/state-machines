import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, historyOf, initConvexTest, jobOf, timersOf } from "../test.setup";
import { post } from "./post";
import { revision } from "./revision";

// Scenario 8: a post (the parent) and its revisions (child rows), with a
// publish scheduled days ahead on convex-test's fake clock.

type PostEvent = (typeof post)["events"]["anyone"]["type"];
type RevisionEvent = (typeof revision)["events"]["anyone"]["type"];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>("writes.fixture:patch");

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const DAY = 24 * 60 * 60_000;
const SUBMIT = { type: "SUBMIT" } as const;
const PUBLISH = { type: "PUBLISH" } as const;
const schedule = (publishAt: number) => ({ type: "SCHEDULE", publishAt }) as const;

async function setup() {
  const t = initConvexTest();
  const { postId, revisionId: first } = await t.mutation(api.publishing.functions.createPost, { title: "Hello", slug: "hello", body: "First draft." });
  const toPost = (event: PostEvent) => t.mutation(api.publishing.functions.sendToPost, { postId, event });
  const toRevision = (revisionId: Id<"revisions">, event: RevisionEvent) => t.mutation(api.publishing.functions.sendToRevision, { revisionId, event });
  const steps = async (revisionId: Id<"revisions">, ...events: RevisionEvent[]) => {
    for (const event of events) expect((await toRevision(revisionId, event)).status, event.type).toBe("done");
  };
  // EDIT hands back the revision it started.
  const edit = async () => (await toPost({ type: "EDIT" })).revisionId!;
  const stage = async () => (await t.run((ctx) => ctx.db.get("posts", postId)))!.state;
  const revisionRow = async (revisionId: Id<"revisions">) => (await t.run((ctx) => ctx.db.get("revisions", revisionId)))!;
  const kinds = async (...ids: Id<"revisions">[]) => Promise.all(ids.map(async (id) => (await revisionRow(id)).state.kind));
  return { t, postId, first, toPost, toRevision, steps, edit, stage, revisionRow, kinds };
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
    expect(await p.revisionRow(p.first)).toMatchObject({ number: 1, body: "First draft.", state: { kind: "draft" } });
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
    // Readers still see the first.
    expect(await p.stage()).toMatchObject({ kind: "published", live: p.first });
    expect(await p.toPost({ type: "EDIT" })).toMatchObject({
      status: "rejected",
      reasons: ["A revision is already being written or reviewed."],
    });

    await p.t.mutation(api.publishing.functions.editRevision, { revisionId: second, title: "Hello", body: "Second." });
    await p.steps(second, SUBMIT, PUBLISH);
    // The post's link told the live revision as it was before the step.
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

  test("a revision is born only by the post's EDIT, so noOpenRevision can't be skipped", async () => {
    const p = await setup();
    // v3: any endpoint's `revision.create` opened a second draft. OPEN comes
    // only from the post, so neither `create` nor `createServer` can send it.
    const fields = { postId: p.postId, number: 9, title: "Sneaky", body: "" };
    expect(await codeOf(p.t.run((ctx) => revision.createServer(ctx, fields, { type: "OPEN" } as never)))).toBe("INVALID_EVENT");
    expect(await p.t.run((ctx) => ctx.db.query("revisions").collect())).toHaveLength(1);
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
    expect(await timersOf(p.t, "revision", second)).toEqual([{ event: "PUBLISH_DUE", dueAt: Date.now() + 4 * DAY }]);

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
    expect(await codeOf(p.toRevision(p.first, { type: "PUBLISH_DUE" } as never))).toMatch(/Validator error/);
    expect(await p.toRevision(p.first, schedule(Date.now() - 1))).toMatchObject({ reasons: ["The publish time has to be in the future."] });
  });

  test("unscheduling cancels the timer", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + DAY), { type: "UNSCHEDULE" });
    expect(await timersOf(p.t, "revision", p.first)).toEqual([]);
    await advance(p.t, 2 * DAY);
    expect(await p.kinds(p.first)).toEqual(["in_review"]);
  });

  test("archiving the post withdraws a scheduled revision, and its timer with it", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    expect(await p.toPost({ type: "ARCHIVE" })).toMatchObject({
      status: "done",
      to: "archived",
      sent: [{ machine: "revision", id: second, event: "POST_ARCHIVED", status: "done", to: "discarded" }],
    });
    expect(await timersOf(p.t, "revision", second)).toEqual([]);
    expect(await p.toRevision(second, PUBLISH)).toMatchObject({ status: "rejected", reasons: ["Discarded is final. Nothing more can happen."] });
    await advance(p.t, 2 * DAY);
    expect(await p.kinds(p.first, second)).toEqual(["published", "discarded"]);
  });

  test("the orphan fallback discards a scheduled revision when its post was removed", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    await p.t.run((ctx) => post.remove(ctx, p.postId));
    await advance(p.t, DAY);
    expect(await p.kinds(second)).toEqual(["discarded"]);
    expect(await timersOf(p.t, "revision", second)).toEqual([]);
    expect((await historyOf(p.t, "revision", second))[0]).toMatchObject({ event: "PUBLISH_DUE", to: "discarded", by: "timer" });
  });

  test("without the orphan fallback, a refused publish link rolls its timer back and rearming fails again", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    // remove() cancels the post's own timers, and nothing of its revisions'.
    await p.t.run((ctx) => post.remove(ctx, p.postId));
    // Reproduce the plain v4 port before the local missing-parent fallback.
    const fallback = vi.spyOn(revision.implementation.guards, "postOpen").mockResolvedValue(true);

    // At the time, the revision's step sends REVISION_PUBLISHED to a post
    // that isn't there. The default `onRefused` throws LINK_REFUSED, so the
    // step rolls back: still scheduled, the timer pending, its job failed.
    await advance(p.t, DAY + 1_000);
    expect(await p.kinds(second)).toEqual(["scheduled"]);
    expect(await jobOf(p.t, "revision", second, "PUBLISH_DUE")).toBe("failed");
    expect((await p.t.query(api.publishing.functions.revisionSteps, { revisionId: second }))!.timers).toMatchObject([
      { event: "PUBLISH_DUE", job: "failed" },
    ]);
    // An operator rearms it, and it fails the same way: the refusal is
    // deterministic, so no rearm can deliver it.
    await p.t.mutation(internal.machines.rearmTimer, { machine: "revision", id: second, event: "PUBLISH_DUE" });
    await advance(p.t, 1_000);
    expect(await jobOf(p.t, "revision", second, "PUBLISH_DUE")).toBe("failed");
    // Nor can anyone publish it by hand, or take it out of `scheduled` and discard it.
    expect(await codeOf(p.toRevision(second, PUBLISH))).toBe("LINK_REFUSED");
    expect(await p.toRevision(second, { type: "DISCARD" })).toMatchObject({ status: "rejected", code: "not_accepted" });
    expect(await p.kinds(second)).toEqual(["scheduled"]);
    // Rearming alone can't repair a deterministic refusal. Restore the app's
    // fallback, then rearm: the orphan is discarded and the timer is gone.
    fallback.mockRestore();
    await p.t.mutation(internal.machines.rearmTimer, { machine: "revision", id: second, event: "PUBLISH_DUE" });
    await advance(p.t, 1_000);
    expect(await p.kinds(second)).toEqual(["discarded"]);
    expect(await timersOf(p.t, "revision", second)).toEqual([]);
  });
});

describe("the write guard", () => {
  test("refuses a reschedule by writing the state, but not an edit to live content", async () => {
    const p = await published();
    expect(await codeOf(p.t.mutation(patch, { table: "revisions", id: p.first, value: { state: { kind: "published", publishedAt: 0 } } }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
    // The endpoint refuses an edit to a published revision...
    expect(await codeOf(p.t.mutation(api.publishing.functions.editRevision, { revisionId: p.first, title: "Hi", body: "Oops" }))).toBe("NOT_A_DRAFT");
    // ...but content is app data, so any other guarded mutation can change it.
    await p.t.mutation(patch, { table: "revisions", id: p.first, value: { body: "Changed live." } });
    expect((await p.revisionRow(p.first)).body).toBe("Changed live.");
  });
});
