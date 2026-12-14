import { callbacks } from "../../capture.setup";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { machines } from "../machines";
import { advanceTime, codeOf, errorDataOf, listHistoryOf, initConvexTest, getInternalCtx, timersOf } from "../test.setup";
import { post } from "./post";
import { revision } from "./revision";

// Scenario 3: a post (the parent) and its revisions (child rows), with a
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
    for (const event of events) {
      if (event.type === "SUBMIT") {
        const draft = await t.query(api.publishing.functions.readDraft, { revisionId });
        expect(await t.mutation(api.publishing.functions.submitReviewed, { revisionId, expectedVersion: draft!.contentVersion })).toMatchObject({ status: "done" });
      } else await toRevision(revisionId, event);
    }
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

describe("reviewing a shared draft", () => {
  const f = api.publishing.functions;
  test.each([
    { change: "title", edits: [{ title: "Hi" }] },
    { change: "body", edits: [{ body: "Second draft." }] },
    { change: "title changed back", edits: [{ title: "Hi" }, { title: "Hello" }] },
  ])("an earlier review expires after an edit ($change)", async ({ edits }) => {
    const { t, first: revisionId, revisionRow } = await setup();
    const read = () => t.query(f.readDraft, { revisionId });
    const submit = (expectedVersion: number) => t.mutation(f.submitReviewed, { revisionId, expectedVersion });
    const reviewed = (await read())!;
    const history = await listHistoryOf(t, "revision", revisionId);
    for (const edit of edits) await t.mutation(f.editRevision, { revisionId, title: reviewed.title, body: reviewed.body, ...edit });

    const edited = await revisionRow(revisionId);
    expect(edited.contentVersion).toBe(reviewed.contentVersion + edits.length);
    expect((await t.query(f.revisionSteps, { revisionId }))?.events).toContainEqual(expect.objectContaining({ event: "SUBMIT", allowed: true }));
    expect(await submit(reviewed.contentVersion)).toEqual({ status: "stale" });
    expect(await revisionRow(revisionId)).toEqual(edited);
    expect(await listHistoryOf(t, "revision", revisionId)).toEqual(history);

    const current = (await read())!;
    expect(current).toEqual({ title: edited.title, body: edited.body, contentVersion: edited.contentVersion });
    expect(await submit(current.contentVersion)).toMatchObject({ status: "done", to: "in_review" });
    expect(await read()).toBeNull();
    expect(await submit(current.contentVersion)).toMatchObject({ status: "rejected" });
    expect(await listHistoryOf(t, "revision", revisionId)).toHaveLength(history.length + 1);
  });

  test("the first review of an untouched older draft can submit version zero", async () => {
    const { t, first: revisionId } = await setup();
    await t.run((ctx) => ctx.db.patch("revisions", revisionId, { contentVersion: undefined }));
    expect(await t.mutation(f.submitReviewed, { revisionId, expectedVersion: 0 })).toMatchObject({ status: "done", to: "in_review" });
  });

  test("a draft saved before versioning starts at zero and the first edit expires its review", async () => {
    const { t, first: revisionId } = await setup();
    await t.run((ctx) => ctx.db.patch("revisions", revisionId, { contentVersion: undefined }));
    const read = () => t.query(f.readDraft, { revisionId });
    expect(await read()).toMatchObject({ contentVersion: 0 });
    await t.mutation(f.editRevision, { revisionId, title: "Changed", body: "First draft." });
    expect(await read()).toMatchObject({ contentVersion: 1 });
    expect(await t.mutation(f.submitReviewed, { revisionId, expectedVersion: 0 })).toEqual({ status: "stale" });
  });

  test("the general event endpoint cannot submit without a version", async () => {
    const p = await setup();
    expect(await codeOf(p.toRevision(p.first, SUBMIT))).toBe("VERSION_REQUIRED");
    expect(await p.kinds(p.first)).toEqual(["draft"]);
  });
});

describe("a post", () => {
  test("the post keeps no history, its revisions do, and the operator can prune", async () => {
    const p = await setup();
    expect(await listHistoryOf(p.t, "post", p.postId)).toEqual([]);
    expect(await listHistoryOf(p.t, "revision", p.first)).toHaveLength(1);
    const pruned = await p.t.mutation(internal.machines.pruneHistory, { before: Date.now() + 1_000 });
    expect(pruned).toEqual({ deleted: 1, more: false });
    expect(await listHistoryOf(p.t, "revision", p.first)).toEqual([]);
  });

  test("a withdrawal bug fails archive and preserves its scheduled child", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + DAY));
    const timer = await timersOf(p.t, "revision", p.first);
    vi.spyOn(callbacks(revision).effects, "discard").mockImplementationOnce(async (ctx, { id }) => {
      await ctx.db.patch("revisions", id, { body: "Partial withdrawal" });
      throw new Error("Withdrawal broke.");
    });
    expect(await codeOf(p.toPost({ type: "ARCHIVE" }))).toBe("Withdrawal broke.");
    expect((await p.stage()).kind).toBe("draft");
    expect(await p.kinds(p.first)).toEqual(["scheduled"]);
    expect((await p.revisionRow(p.first)).body).toBe("First draft.");
    expect(await timersOf(p.t, "revision", p.first)).toEqual(timer);
    expect(await p.toPost({ type: "ARCHIVE" })).toMatchObject({ from: "draft", to: "archived" });
    expect(await p.kinds(p.first)).toEqual(["discarded"]);
  });

  test("goes live when its first revision is reviewed and published", async () => {
    const p = await setup();
    expect(await p.revisionRow(p.first)).toMatchObject({ number: 1, body: "First draft.", state: { kind: "draft" } });
    await p.t.mutation(api.publishing.functions.editRevision, { revisionId: p.first, title: "Hello", body: "Better." });
    await p.steps(p.first, SUBMIT);
    expect((await p.revisionRow(p.first)).state).toEqual({ kind: "in_review", submittedAt: Date.now() });
    const result = await p.toRevision(p.first, PUBLISH);
    // One step, two machines: the revision told the post.
    expect(result).toMatchObject({ to: "published" });
    expect(await p.stage()).toEqual({ kind: "published", live: p.first, publishedAt: Date.now() });
  });

  test("editing a live post starts a draft revision, which replaces the live one when it's published", async () => {
    const p = await published();
    const second = await p.edit();
    expect(await p.revisionRow(second)).toMatchObject({ number: 2, body: "First draft.", state: { kind: "draft" } });
    // Readers still see the first.
    expect(await p.stage()).toMatchObject({ kind: "published", live: p.first });
    expect(await errorDataOf(p.toPost({ type: "EDIT" }))).toMatchObject({
      code: "GUARD_BLOCKED",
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
    // OPEN comes only from the post, so even an internal `create` can't open
    // a second draft.
    const fields = { postId: p.postId, contentVersion: 0, number: 9, title: "Sneaky", body: "" };
    expect(await codeOf(p.t.run((ctx) => revision.create(ctx, fields, { type: "OPEN" } as never)))).toBe("INVALID_EVENT");
    expect(await p.t.run((ctx) => ctx.db.query("revisions").collect())).toHaveLength(1);
  });
});

describe("a scheduled publish", () => {
  test("publishes days ahead, and rescheduling moves the timer", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + 3 * DAY));
    expect((await p.revisionRow(second)).state).toEqual({ kind: "scheduled", publishAt: Date.now() + 3 * DAY });

    await advanceTime(p.t, DAY);
    // Stays scheduled; the `at` timer follows the field.
    await p.steps(second, schedule(Date.now() + 4 * DAY));
    expect(await timersOf(p.t, "revision", second)).toEqual([{ event: "PUBLISH_DUE", dueAt: Date.now() + 4 * DAY }]);

    // Day 3, the old time: nothing.
    await advanceTime(p.t, 2 * DAY);
    expect(await p.kinds(second)).toEqual(["scheduled"]);
    // Day 5, the new time.
    await advanceTime(p.t, 2 * DAY);
    expect(await p.kinds(p.first, second)).toEqual(["superseded", "published"]);
    expect(await p.stage()).toMatchObject({ kind: "published", live: second });
    // The timer's step, on the record.
    expect((await listHistoryOf(p.t, "revision", second))[0]).toMatchObject({ event: "PUBLISH_DUE", by: "timer", to: "published" });
  });

  test("no caller can send the timer's event, and a time in the past is refused", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + 2 * DAY));
    expect(await codeOf(p.toRevision(p.first, { type: "PUBLISH_DUE" } as never))).toMatch(/Validator error/);
    expect(await errorDataOf(p.toRevision(p.first, schedule(Date.now() - 1)))).toMatchObject({ code: "GUARD_BLOCKED", reasons: ["The publish time has to be in the future."] });
  });

  test("unscheduling cancels the timer", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + DAY), { type: "UNSCHEDULE" });
    expect(await timersOf(p.t, "revision", p.first)).toEqual([]);
    await advanceTime(p.t, 2 * DAY);
    expect(await p.kinds(p.first)).toEqual(["in_review"]);
  });

  test("archiving the post withdraws a scheduled revision, and its timer with it", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    expect(await p.toPost({ type: "ARCHIVE" })).toMatchObject({
      from: "published",
      to: "archived",
    });
    expect(await timersOf(p.t, "revision", second)).toEqual([]);
    expect(await errorDataOf(p.toRevision(second, PUBLISH))).toMatchObject({ code: "NOT_ACCEPTED", reasons: ["discarded is final. Nothing more can happen."] });
    await advanceTime(p.t, 2 * DAY);
    expect(await p.kinds(p.first, second)).toEqual(["published", "discarded"]);
  });

  test("purge is internal, requires a final state unless forced, and does not cascade", async () => {
    const p = await setup();
    const publicPurge = makeFunctionReference<"mutation", { id: Id<"posts"> }>("writes.fixture:publicPurge");
    const purgePost = makeFunctionReference<"mutation", { id: Id<"posts">; force?: boolean }>("writes.fixture:purgePost");
    expect(await codeOf(p.t.mutation(publicPurge, { id: p.postId }))).toBe("INTERNAL_ONLY");
    expect(await codeOf(p.t.mutation(purgePost, { id: p.postId }))).toBe("NOT_FINAL");
    await p.toPost({ type: "ARCHIVE" });
    await p.t.mutation(purgePost, { id: p.postId });
    expect(await p.t.run((ctx) => ctx.db.get("posts", p.postId))).toBeNull();
    expect(await p.kinds(p.first)).toEqual(["discarded"]);
    // Post history is off, so its purge is recorded nowhere.
    expect(await listHistoryOf(p.t, "post", p.postId)).toEqual([]);
  });

  test("the orphan fallback discards a scheduled revision when its post was removed", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    await p.t.run(async (ctx) => post.purge(await getInternalCtx(machines, ctx), p.postId, { force: true }));
    await advanceTime(p.t, DAY);
    expect(await p.kinds(second)).toEqual(["discarded"]);
    expect(await timersOf(p.t, "revision", second)).toEqual([]);
    expect((await listHistoryOf(p.t, "revision", second))[0]).toMatchObject({ event: "PUBLISH_DUE", to: "discarded", by: "timer" });
  });

  test("a thrown timer effect is failing work, visible to the operator and retried once it's fixed", async () => {
    const p = await setup();
    await p.steps(p.first, SUBMIT, schedule(Date.now() + DAY));
    const publish = vi.spyOn(callbacks(revision).effects, "publish").mockRejectedValueOnce(new Error("Publisher unavailable."));
    await advanceTime(p.t, DAY + 1_000);
    expect(await p.kinds(p.first)).toEqual(["scheduled"]);
    expect(await p.t.query(internal.machines.listFailingTimers, {})).toEqual([
      expect.objectContaining({ machine: "revision", subject: p.first, state: "scheduled", event: "PUBLISH_DUE", dueAt: Date.now() - 1_000, error: "Publisher unavailable." }),
    ]);
    expect((await p.t.query(api.publishing.functions.revisionSteps, { revisionId: p.first }))!.timers).toEqual([{ event: "PUBLISH_DUE", dueAt: Date.now() - 1_000 }]);
    publish.mockRestore();
    expect(await p.t.mutation(internal.machines.retryFailingTimers, { machine: "revision" })).toBe(1);
    await advanceTime(p.t, 1_000);
    expect(await p.kinds(p.first)).toEqual(["published"]);
    expect(await p.t.query(internal.machines.listFailingTimers, {})).toEqual([]);
  });

  test("manual publication rolls back with a broken supersession below its post", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT);
    vi.spyOn(callbacks(revision).effects, "supersede").mockRejectedValueOnce(new Error("Supersession broke."));
    expect(await codeOf(p.toRevision(second, PUBLISH))).toBe("Supersession broke.");
    expect(await p.kinds(p.first, second)).toEqual(["published", "in_review"]);
    expect((await p.t.run((ctx) => ctx.db.get("posts", p.postId)))!.state).toMatchObject({ kind: "published", live: p.first });
  });

  test("a broken supersession fails scheduled publication, rolls back everything and is retried", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    const original = await p.revisionRow(p.first);
    const history = await listHistoryOf(p.t, "revision", second);
    vi.spyOn(callbacks(revision).effects, "supersede").mockImplementationOnce(async (ctx, { id }) => {
      await ctx.db.patch("revisions", id, { body: "Partial supersession" });
      throw new Error("Supersession broke.");
    });
    await advanceTime(p.t, DAY + 1);
    // The error crosses ignore: no publication or partial supersession commits.
    expect(await p.kinds(p.first, second)).toEqual(["published", "scheduled"]);
    expect((await p.revisionRow(p.first)).body).toBe(original.body);
    expect((await p.t.run((ctx) => ctx.db.get("posts", p.postId)))!.state).toMatchObject({ kind: "published", live: p.first });
    expect(await listHistoryOf(p.t, "revision", second)).toEqual(history);
    expect(await timersOf(p.t, "revision", second)).toEqual([{ event: "PUBLISH_DUE", dueAt: Date.now() - 1 }]);
    expect(await p.t.query(internal.machines.listFailingTimers, {})).toEqual([
      expect.objectContaining({ machine: "revision", subject: second, event: "PUBLISH_DUE", error: "Supersession broke.", attempts: 1 }),
    ]);
    expect(await p.t.mutation(internal.machines.retryFailingTimers, { machine: "revision", event: "PUBLISH_DUE" })).toBe(1);
    await advanceTime(p.t, 100);
    expect(await p.kinds(p.first, second)).toEqual(["superseded", "published"]);
    expect((await p.t.run((ctx) => ctx.db.get("posts", p.postId)))!.state).toMatchObject({ kind: "published", live: second });
    expect(await p.t.query(internal.machines.listFailingTimers, {})).toEqual([]);
  });

  test("without the postOpen guard, an orphan publishes and records the ignored link", async () => {
    const p = await published();
    const second = await p.edit();
    await p.steps(second, SUBMIT, schedule(Date.now() + DAY));
    await p.t.run(async (ctx) => post.purge(await getInternalCtx(machines, ctx), p.postId, { force: true }));
    // This is the limit of ignore, not the normal path. The real guard
    // discards an orphan. A broken guard lets it publish without a post.
    vi.spyOn(callbacks(revision).guards, "postOpen").mockResolvedValueOnce(true);
    await advanceTime(p.t, DAY + 1_000);
    expect(await p.kinds(second)).toEqual(["published"]);
    expect(await timersOf(p.t, "revision", second)).toEqual([]);
    expect((await listHistoryOf(p.t, "revision", second))[0]).toMatchObject({
      kind: "ignored", event: "PUBLISH_DUE", reasons: [expect.stringContaining("No posts row")],
    });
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
