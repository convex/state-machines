import { codeOf } from "../test.code";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, created, errorOf, historyOf, initConvexTest, timersOf } from "../test.setup";
import { review } from "./review";
import { approval, ESCALATE_AFTER_MS } from "./approval";

// Scenario 3: document approval. A document's review, and one approval row
// per approver with its own machine; the document moves on a join. On fake
// time, for the 48-hour escalation.

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup(approvers = ["ana", "ben", "cat"]) {
  const t = initConvexTest();
  const as = (subject: string, roles?: string[]) => t.withIdentity({ subject, roles });
  const owner = as("olivia");
  const documentId = await created(owner.mutation(api.approval.approvals.createDocument, { title: "Q3 budget" }));
  const submitted = await owner.mutation(api.approval.approvals.submit, { documentId, approvers });
  expect(submitted).toMatchObject({
    status: "done",
    to: "in_review",
  });
  if (submitted.status !== "done") throw new Error("Review was not submitted.");
  const ids = submitted.created.approvals ?? [];
  expect(ids).toHaveLength(approvers.length);
  const document = () => t.run(async (ctx) => (await ctx.db.get("documents", documentId))!);
  const approvals = (round = 1) =>
    t.run((ctx) =>
      ctx.db
        .query("approvals")
        .withIndex("by_document_round", (q) => q.eq("documentId", documentId).eq("round", round))
        .collect(),
    );
  const decisionOf = async (approverId: string, round = 1) => (await approvals(round)).find((row) => row.approverId === approverId);
  const idOf = async (approverId: string): Promise<Id<"approvals">> => ids[approvers.indexOf(approverId)];
  const approve = (who: string) => as(who).mutation(api.approval.approvals.decide, { documentId, decision: { type: "APPROVE" } });
  const reject = (who: string, reason: string) =>
    as(who).mutation(api.approval.approvals.decide, { documentId, decision: { type: "REJECT", reason } });
  const notifications = (to: string) =>
    t.run((ctx) =>
      ctx.db
        .query("notifications")
        .withIndex("by_to", (q) => q.eq("to", to))
        .collect(),
    );
  return { t, as, owner, documentId, document, approvals, decisionOf, idOf, approve, reject, notifications };
}

describe("the join", () => {
  test("three approvers: the last approval approves the document, in its own transaction", async () => {
    const s = await setup();
    // Each approval was born by the review's SUBMIT, pending for 48 hours.
    expect((await s.approvals()).map((row) => [row.approverId, row.state])).toEqual(
      ["ana", "ben", "cat"].map((id) => [id, { kind: "pending", overdueAt: Date.now() + ESCALATE_AFTER_MS }]),
    );
    // Each approval tells the document; the guard says it isn't the last yet.
    expect(await s.approve("ana")).toMatchObject({
      to: "approved",
    });
    await s.approve("ben");
    expect((await s.document()).state.kind).toBe("in_review");
    expect(await s.approve("cat")).toMatchObject({ status: "done", to: "approved" });
    expect((await s.document()).state).toMatchObject({ kind: "approved", round: 1 });
    // "Others still to decide" is still a step: the birth, the submit, then three approvals.
    expect((await historyOf(s.t, "review", s.documentId)).map((step) => `${step.from}>${step.to}`)).toEqual([
      "start>draft",
      "draft>in_review",
      "in_review>in_review",
      "in_review>in_review",
      "in_review>approved",
    ]);
  });

  test("one rejection rejects the document at once, and its link closes the round's other approvals", async () => {
    const s = await setup();
    await s.approve("ana");
    const [ana, cat] = [await s.idOf("ana"), await s.idOf("cat")];
    // One step, four rows: ben's approval, the document, and a fan-out to the
    // others. Ana has decided, so she refuses it, and the rejection stands.
    expect(await s.reject("ben", "The travel line is double counted.")).toMatchObject({
      status: "done",
      to: "rejected",
    });
    // The receiver read the reason from the sending approval.
    expect((await s.document()).state).toEqual({
      kind: "rejected",
      round: 1,
      rejectedBy: "ben",
      reason: "The travel line is double counted.",
      rejectedAt: expect.any(Number),
    });
    // Ana's refusal is in the review's history: on v3 it was recorded nowhere.
    expect((await historyOf(s.t, "review", s.documentId)).at(-1)).toMatchObject({
      event: "REJECTED",
      by: `approval:${await s.idOf("ben")}`,
      kind: "ignored",
      reasons: [`approval ${ana} refused ROUND_CLOSED: approved is final. Nothing more can happen.`],
    });
    expect((await s.approvals()).map((row) => row.state.kind)).toEqual(["approved", "rejected", "cancelled"]);
    // Cat's escalation timer went with her pending state.
    expect(await timersOf(s.t, "approval", cat)).toEqual([]);
    await advance(s.t, ESCALATE_AFTER_MS + 60_000, 60_000);
    expect(await s.notifications("olivia")).toEqual([]);
    expect(await errorOf(s.approve("cat"))).toMatchObject({ code: "NOT_FOUND" });
    expect(await s.as("cat").run((ctx) => approval.send(ctx, cat, { type: "APPROVE" }))).toMatchObject({
      status: "rejected",
      code: "NOT_ACCEPTED",
      reasons: ["cancelled is final. Nothing more can happen."],
    });
  });

  test("a close-round receiver bug fails the rejection and undoes earlier successful fan-out deliveries", async () => {
    const s = await setup();
    const before = await s.t.run(async (ctx) => ({
      document: await ctx.db.get("documents", s.documentId),
      approvals: await ctx.db.query("approvals").collect(),
      timers: await ctx.db.query("machineTimers").collect(),
      history: await ctx.db.query("machineHistory").collect(),
      notifications: await ctx.db.query("notifications").collect(),
    }));
    const close = codeOf(approval).effects.close;
    const broken = vi.spyOn(codeOf(approval).effects, "close").mockImplementation(async (ctx, args) => {
      if (args.row.approverId === "cat") {
        await ctx.db.insert("notifications", { to: "operator", text: "Close-round wrote" });
        throw new Error("Close-round receiver bug");
      }
      return close(ctx, args);
    });
    expect(await errorOf(s.reject("ben", "Needs work"))).toContain("Close-round receiver bug");
    expect(
      await s.t.run(async (ctx) => ({
        document: await ctx.db.get("documents", s.documentId),
        approvals: await ctx.db.query("approvals").collect(),
        timers: await ctx.db.query("machineTimers").collect(),
        history: await ctx.db.query("machineHistory").collect(),
        notifications: await ctx.db.query("notifications").collect(),
      })),
    ).toEqual(before);
    broken.mockRestore();
    expect(await s.reject("ben", "Needs work")).toMatchObject({ status: "done", to: "rejected" });
    expect((await s.approvals()).map((row) => row.state.kind)).toEqual(["cancelled", "rejected", "cancelled"]);
  });

  test("resubmitting after a rejection starts a new round; the old round's decisions don't count", async () => {
    const s = await setup(["ana", "ben"]);
    await s.approve("ana");
    await s.reject("ben", "Missing the appendix.");
    await s.owner.mutation(api.approval.approvals.submit, { documentId: s.documentId, approvers: ["ana", "ben"] });
    expect((await s.document()).state).toMatchObject({ kind: "in_review", round: 2 });
    expect((await s.approvals(2)).map((row) => row.state.kind)).toEqual(["pending", "pending"]);
    await s.approve("ben");
    expect((await s.document()).state.kind).toBe("in_review");
    await s.approve("ana");
    expect((await s.document()).state).toMatchObject({ kind: "approved", round: 2 });
  });
});

describe("who can decide", () => {
  test("only the listed approvers, at the endpoint and in the machine's role", async () => {
    const s = await setup();
    expect(await errorOf(s.approve("dan"))).toMatchObject({ code: "NOT_FOUND" });
    // Straight to the machine, signed in as someone else: the `approver`
    // role reads who's asking from ctx.auth, before any guard.
    const anas = (await s.decisionOf("ana"))!;
    expect(await s.as("dan").run((ctx) => approval.send(ctx, anas._id, { type: "APPROVE" }))).toEqual({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only the assigned approver can decide."],
    });
    const steps = await s.as("ana").query(api.approval.approvals.waitingForMe, {});
    expect(steps).toEqual([{ approvalId: anas._id, documentId: s.documentId, kind: "pending" }]);
    // Closing a round is the review's link: no caller can send it.
    expect(await errorOf(s.t.run((ctx) => approval.send(ctx, anas._id, { type: "ROUND_CLOSED" } as never)))).toMatchObject({
      code: "INVALID_EVENT",
    });
    // Nor add an approver: REQUEST, the approval's start, is the review's too (v3 let any mutation create one).
    const fields = { documentId: s.documentId, round: 1, approverId: "mallory" };
    expect(await errorOf(s.t.run((ctx) => approval.create(ctx, fields, { type: "REQUEST" } as never)))).toMatchObject({
      code: "INVALID_EVENT",
    });
    expect(await s.approvals()).toHaveLength(3);
  });

  test("the owner submits: someone else's SUBMIT is refused by the review's role", async () => {
    const t = initConvexTest();
    const documentId = await created(t.withIdentity({ subject: "olivia" }).mutation(api.approval.approvals.createDocument, { title: "Plan" }));
    expect(await t.withIdentity({ subject: "ana" }).mutation(api.approval.approvals.submit, { documentId, approvers: ["ana"] })).toEqual({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only the document's owner can do that."],
    });
  });

  test("reassigning hands it over with a fresh 48 hours; only the owner or an admin can", async () => {
    const s = await setup(["ana", "ben"]);
    await advance(s.t, 24 * 60 * 60 * 1000, 60_000);
    const anas = await s.idOf("ana");
    const reassign = (who: ReturnType<typeof s.as>, approverId: string) =>
      who.mutation(api.approval.approvals.reassign, { approvalId: anas, approverId });

    expect(await reassign(s.as("ben"), "dan")).toMatchObject({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only the document's owner or an admin can reassign an approval."],
    });
    expect(await reassign(s.owner, "ben")).toMatchObject({
      status: "rejected",
      code: "GUARD_BLOCKED",
      reasons: ["They're already an approver in this round."],
    });
    expect(await reassign(s.as("root", ["admin"]), "dan")).toMatchObject({ from: "pending", to: "pending" });
    expect(await s.decisionOf("dan")).toMatchObject({ approverId: "dan", state: { kind: "pending" } });
    // Moving overdueAt restarts the deadline while pending stays pending.
    expect(await timersOf(s.t, "approval", anas)).toMatchObject([{ event: "OVERDUE", dueAt: Date.now() + ESCALATE_AFTER_MS }]);
    expect(await s.notifications("dan")).toMatchObject([{ text: 'Please review "Q3 budget".' }]);
    expect(await errorOf(s.approve("ana"))).toMatchObject({ code: "NOT_FOUND" });

    // 30 hours on, past Ana's first 48 but not Dan's: only Ben escalated.
    await advance(s.t, 30 * 60 * 60 * 1000, 60_000);
    expect(await s.notifications("olivia")).toEqual([expect.objectContaining({ text: `ben hasn't decided on "Q3 budget" in 48 hours.` })]);
    await s.approve("dan");
    await s.approve("ben");
    expect((await s.document()).state.kind).toBe("approved");
  });

  test("48 hours without a decision escalates, and an escalated approval can still be decided", async () => {
    const s = await setup(["ana"]);
    await advance(s.t, ESCALATE_AFTER_MS + 60_000, 60_000);
    expect((await s.decisionOf("ana"))!.state).toEqual({ kind: "escalated", escalatedAt: expect.any(Number) });
    expect(await s.notifications("olivia")).toMatchObject([{ text: `ana hasn't decided on "Q3 budget" in 48 hours.` }]);
    await s.approve("ana");
    expect((await s.document()).state.kind).toBe("approved");
  });
});

test("a rejection's reason must be valid on the sender before its link runs", async () => {
  const s = await setup(["ana", "ben"]);
  vi.spyOn(codeOf(approval).effects, "reject").mockImplementation(async () => ({ kind: "rejected", decidedAt: Date.now() }) as never);
  expect(await errorOf(s.reject("ben", "No."))).toMatchObject({ code: "WRONG_STATE" });
  expect((await s.approvals()).map((row) => row.state.kind)).toEqual(["pending", "pending"]);
  expect((await s.document()).state.kind).toBe("in_review");
});

test("a link with the wrong table's ID compiles, then rolls back the decision, history and timers", async () => {
  const s = await setup(["ana"]);
  const id = await s.idOf("ana");
  const before = await timersOf(s.t, "approval", id);
  vi.spyOn(codeOf(approval).links, "review.APPROVED").mockReturnValue(id);
  expect(await errorOf(s.approve("ana"))).toMatchObject({ code: "LINK_TARGET" });
  expect((await s.document()).state.kind).toBe("in_review");
  expect((await s.decisionOf("ana"))!.state.kind).toBe("pending");
  expect(await timersOf(s.t, "approval", id)).toEqual(before);
  expect((await historyOf(s.t, "approval", id)).map((step) => step.event)).toEqual(["REQUEST"]);
});

test("fan-out resolves IDs once and receivers read the review's saved row by from", async () => {
  const s = await setup();
  await s.approve("ana");
  const resolver = codeOf(review).links["approval.ROUND_CLOSED"];
  const targets: string[] = [];
  const resolve = vi.spyOn(codeOf(review).links, "approval.ROUND_CLOSED").mockImplementation(async (args) => {
    const ids = await resolver(args);
    targets.push(...(Array.isArray(ids) ? ids : [ids]));
    return ids;
  });
  const originalClose = codeOf(approval).effects.close;
  const close = vi.spyOn(codeOf(approval).effects, "close").mockImplementation(async (ctx, args) => {
    expect(args.from).toEqual({ machine: "review", id: s.documentId });
    expect(args.event).toEqual({ type: "ROUND_CLOSED" });
    expect(await ctx.db.get("documents", s.documentId)).toMatchObject({ state: { kind: "rejected", reason: "No.", rejectedBy: "ben" } });
    return await originalClose(ctx, args);
  });
  await s.reject("ben", "No.");
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(targets.sort()).toEqual([await s.idOf("ana"), await s.idOf("cat")].sort());
  expect(close).toHaveBeenCalledTimes(1);
  expect((await historyOf(s.t, "review", s.documentId)).at(-1)).toMatchObject({ kind: "ignored" });
});

test("an invalid ignore target is a sender wiring error and still aborts the rejection", async () => {
  const s = await setup(["ana", "ben"]);
  vi.spyOn(codeOf(review).links, "approval.ROUND_CLOSED").mockReturnValue([s.documentId]);
  expect(await errorOf(s.reject("ben", "No."))).toMatchObject({ code: "LINK_TARGET" });
  expect((await s.document()).state.kind).toBe("in_review");
  expect((await s.decisionOf("ben"))!.state.kind).toBe("pending");
  expect((await historyOf(s.t, "review", s.documentId)).map((row) => row.kind)).toEqual(["step", "step"]);
});
