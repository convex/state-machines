import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, errorOf, historyOf, initConvexTest, timersOf } from "../test.setup";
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
  const documentId = await owner.mutation(api.approval.approvals.createDocument, { title: "Q3 budget" });
  expect(await owner.mutation(api.approval.approvals.submit, { documentId, approvers })).toMatchObject({
    status: "done",
    to: "in_review",
  });
  const document = () => t.run(async (ctx) => (await ctx.db.get("documents", documentId))!);
  const approvals = (round = 1) =>
    t.run((ctx) =>
      ctx.db
        .query("approvals")
        .withIndex("by_document_round", (q) => q.eq("documentId", documentId).eq("round", round))
        .collect(),
    );
  const decisionOf = async (approverId: string, round = 1) =>
    (await approvals(round)).find((row) => row.state.approverId === approverId);
  const idOf = async (approverId: string): Promise<Id<"approvals">> => (await decisionOf(approverId))!._id;
  const approve = (who: string) =>
    as(who).mutation(api.approval.approvals.decide, { documentId, decision: { type: "APPROVE" } });
  const reject = (who: string, reason: string) =>
    as(who).mutation(api.approval.approvals.decide, { documentId, decision: { type: "REJECT", reason } });
  const notifications = (to: string) =>
    t.run((ctx) => ctx.db.query("notifications").withIndex("by_to", (q) => q.eq("to", to)).collect());
  return { t, as, owner, documentId, document, approvals, decisionOf, idOf, approve, reject, notifications };
}

describe("the join", () => {
  test("three approvers: the last approval approves the document, in its own transaction", async () => {
    const s = await setup();
    expect((await s.approvals()).map((row) => row.state)).toEqual([
      { kind: "pending", approverId: "ana" },
      { kind: "pending", approverId: "ben" },
      { kind: "pending", approverId: "cat" },
    ]);
    // Each approval tells the document; the guard says it isn't the last yet.
    expect(await s.approve("ana")).toMatchObject({
      to: "approved",
      sent: [{ machine: "review", event: "APPROVED", status: "done", to: "in_review" }],
    });
    await s.approve("ben");
    expect((await s.document()).state.kind).toBe("in_review");
    expect(await s.approve("cat")).toMatchObject({
      sent: [{ machine: "review", event: "APPROVED", status: "done", to: "approved" }],
    });
    expect((await s.document()).state).toMatchObject({ kind: "approved", round: 1 });
    // "Others still to decide" is still a step: the submit, then three approvals.
    expect((await historyOf(s.t, "review", s.documentId)).map((step) => `${step.from}>${step.to}`)).toEqual([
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
    // One step, five rows: ben's approval, the document, and a fan-out to the
    // others. Ana has decided, so she refuses it, and the rejection stands.
    expect(await s.reject("ben", "The travel line is double counted.")).toMatchObject({
      status: "done",
      to: "rejected",
      sent: [
        { machine: "review", event: "REJECTED", status: "done", to: "rejected" },
        { machine: "approval", id: ana, event: "ROUND_CLOSED", status: "rejected", reasons: ["Approved is final. Nothing more can happen."] },
        { machine: "approval", id: cat, event: "ROUND_CLOSED", status: "done", to: "cancelled" },
      ],
    });
    // The reason came with the link.
    expect((await s.document()).state).toEqual({
      kind: "rejected",
      round: 1,
      rejectedBy: "ben",
      reason: "The travel line is double counted.",
      rejectedAt: expect.any(Number),
    });
    expect((await s.approvals()).map((row) => row.state.kind)).toEqual(["approved", "rejected", "cancelled"]);
    // Cat's escalation timer went with her pending state.
    expect(await timersOf(s.t, "approval", cat)).toEqual([]);
    await advance(s.t, ESCALATE_AFTER_MS + 60_000, 60_000);
    expect(await s.notifications("olivia")).toEqual([]);
    expect(await errorOf(s.approve("cat"))).toMatchObject({ code: "NOT_FOUND" });
    expect(await s.as("cat").run((ctx) => approval.send(ctx, cat, { type: "APPROVE" }))).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Not needed is final. Nothing more can happen."],
    });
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
  test("only the listed approvers, at the endpoint and in the machine's guard", async () => {
    const s = await setup();
    expect(await errorOf(s.approve("dan"))).toMatchObject({ code: "NOT_FOUND" });
    // Straight to the machine, signed in as someone else: the guard reads
    // who's asking from ctx.auth, so there's no actor to pass.
    const anas = (await s.decisionOf("ana"))!;
    const sent = await s.as("dan").run((ctx) => approval.send(ctx, anas._id, { type: "APPROVE" }));
    expect(sent).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["Only the assigned approver can decide."],
    });
    const steps = await s.as("ana").query(api.approval.approvals.waitingForMe, {});
    expect(steps).toEqual([{ approvalId: anas._id, documentId: s.documentId, kind: "pending" }]);
    // Closing a round is the review's link: no caller can send it.
    expect(
      await errorOf(s.t.run((ctx) => approval.send(ctx, anas._id, { type: "ROUND_CLOSED" } as never))),
    ).toMatchObject({ code: "INVALID_EVENT" });
  });

  test("reassigning hands it over with a fresh 48 hours; only the owner or an admin can", async () => {
    const s = await setup(["ana", "ben"]);
    await advance(s.t, 24 * 60 * 60 * 1000, 60_000);
    const anas = await s.idOf("ana");
    const reassign = (who: ReturnType<typeof s.as>, approverId: string) =>
      who.mutation(api.approval.approvals.reassign, { approvalId: anas, approverId });

    expect(await reassign(s.as("ben"), "dan")).toMatchObject({
      status: "rejected",
      reasons: ["Only the document's owner or an admin can reassign an approval."],
    });
    expect(await reassign(s.owner, "ben")).toMatchObject({
      status: "rejected",
      reasons: ["They're already an approver in this round."],
    });
    expect(await reassign(s.as("root", ["admin"]), "dan")).toMatchObject({ from: "pending", to: "pending" });
    expect((await s.decisionOf("dan"))!.state).toEqual({ kind: "pending", approverId: "dan" });
    expect(await timersOf(s.t, "approval", anas)).toMatchObject([
      { event: "OVERDUE", dueAt: Date.now() + ESCALATE_AFTER_MS },
    ]);
    expect(await s.notifications("dan")).toMatchObject([{ text: 'Please review "Q3 budget".' }]);
    expect(await errorOf(s.approve("ana"))).toMatchObject({ code: "NOT_FOUND" });

    // 30 hours on, past Ana's first 48 but not Dan's: only Ben escalated.
    await advance(s.t, 30 * 60 * 60 * 1000, 60_000);
    expect(await s.notifications("olivia")).toEqual([
      expect.objectContaining({ text: `ben hasn't decided on "Q3 budget" in 48 hours.` }),
    ]);
    await s.approve("dan");
    await s.approve("ben");
    expect((await s.document()).state.kind).toBe("approved");
  });

  test("48 hours without a decision escalates, and an escalated approval can still be decided", async () => {
    const s = await setup(["ana"]);
    await advance(s.t, ESCALATE_AFTER_MS + 60_000, 60_000);
    expect((await s.decisionOf("ana"))!.state).toEqual({
      kind: "escalated",
      approverId: "ana",
      escalatedAt: expect.any(Number),
    });
    expect(await s.notifications("olivia")).toMatchObject([{ text: `ana hasn't decided on "Q3 budget" in 48 hours.` }]);
    await s.approve("ana");
    expect((await s.document()).state.kind).toBe("approved");
  });
});
