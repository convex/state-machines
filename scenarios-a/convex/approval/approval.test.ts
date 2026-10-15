import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, errorOf, initConvexTest } from "../test.setup";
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
    status: "transitioned",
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
    (await approvals(round)).find((row) => row.decision.approverId === approverId);
  const approve = (who: string) =>
    as(who).mutation(api.approval.approvals.decide, { documentId, decision: { type: "APPROVE" } });
  const reject = (who: string, reason: string) =>
    as(who).mutation(api.approval.approvals.decide, { documentId, decision: { type: "REJECT", reason } });
  const notifications = (to: string) =>
    t.run((ctx) => ctx.db.query("notifications").withIndex("by_to", (q) => q.eq("to", to)).collect());
  return { t, as, owner, documentId, document, approvals, decisionOf, approve, reject, notifications };
}

describe("the join", () => {
  test("three approvers: the last approval approves the document, in its own transaction", async () => {
    const s = await setup();
    expect((await s.approvals()).map((row) => row.decision)).toMatchObject([
      { status: "pending", approverId: "ana" },
      { status: "pending", approverId: "ben" },
      { status: "pending", approverId: "cat" },
    ]);
    // Each approval tells the document; the guard says it isn't the last yet.
    expect(await s.approve("ana")).toMatchObject({
      to: "approved",
      sent: [{ machine: "review", event: "APPROVED", to: "in_review" }],
    });
    await s.approve("ben");
    expect((await s.document()).review.status).toBe("in_review");
    expect(await s.approve("cat")).toMatchObject({
      sent: [{ machine: "review", event: "APPROVED", to: "approved" }],
    });
    expect(await s.document()).toMatchObject({ review: { status: "approved", round: 1 }, reviewRev: 4 });
  });

  test("one rejection rejects the document at once, and closes the round's other approvals", async () => {
    const s = await setup();
    await s.approve("ana");
    expect(await s.reject("ben", "The travel line is double counted.")).toMatchObject({
      sent: [{ machine: "review", event: "REJECTED", to: "rejected" }],
    });
    // The reason came from the approval that sent REJECTED: links carry no payload.
    expect((await s.document()).review).toEqual({
      status: "rejected",
      round: 1,
      rejectedBy: "ben",
      reason: "The travel line is double counted.",
      rejectedAt: expect.any(Number),
    });
    expect((await s.approvals()).map((row) => row.decision.status)).toEqual(["approved", "rejected", "cancelled"]);
    // Cat's escalation timer went with her pending state.
    await advance(s.t, ESCALATE_AFTER_MS + 60_000, 60_000);
    expect(await s.notifications("olivia")).toEqual([]);
    expect(await errorOf(s.approve("cat"))).toMatchObject({ code: "NOT_FOUND" });
    const cats = (await s.decisionOf("cat"))!._id;
    expect(await s.t.run((ctx) => approval.send(ctx, cats, { type: "APPROVE" }, { actor: { id: "cat" } }))).toMatchObject({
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
    expect((await s.document()).review).toMatchObject({ status: "in_review", round: 2 });
    expect((await s.approvals(2)).map((row) => row.decision.status)).toEqual(["pending", "pending"]);
    await s.approve("ben");
    expect((await s.document()).review.status).toBe("in_review");
    await s.approve("ana");
    expect((await s.document()).review).toMatchObject({ status: "approved", round: 2 });
  });
});

describe("who can decide", () => {
  test("only the listed approvers, at the endpoint and in the machine's guard", async () => {
    const s = await setup();
    expect(await errorOf(s.approve("dan"))).toMatchObject({ code: "NOT_FOUND" });
    // Straight to the machine, with someone else's approval: the guard refuses.
    const anas = (await s.decisionOf("ana"))!;
    const sent = await s.t.run((ctx) => approval.send(ctx, anas._id, { type: "APPROVE" }, { actor: { id: "dan" } }));
    expect(sent).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["Only the assigned approver can decide."],
    });
    const steps = await s.as("ana").query(api.approval.approvals.waitingForMe, {});
    expect(steps).toEqual([{ approvalId: anas._id, documentId: s.documentId, status: "pending" }]);
  });

  test("reassigning hands it over with a fresh 48 hours; only the owner or an admin can", async () => {
    const s = await setup(["ana", "ben"]);
    await advance(s.t, 24 * 60 * 60 * 1000, 60_000);
    const anas = (await s.decisionOf("ana"))!._id;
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
    expect((await s.decisionOf("dan"))!.decision).toMatchObject({
      status: "pending",
      timer: { dueAt: Date.now() + ESCALATE_AFTER_MS },
    });
    expect(await s.notifications("dan")).toMatchObject([{ text: 'Please review "Q3 budget".' }]);
    expect(await errorOf(s.approve("ana"))).toMatchObject({ code: "NOT_FOUND" });

    // 30 hours on, past Ana's first 48 but not Dan's: nothing escalated.
    await advance(s.t, 30 * 60 * 60 * 1000, 60_000);
    expect(await s.notifications("olivia")).toEqual([
      expect.objectContaining({ text: `ben hasn't decided on "Q3 budget" in 48 hours.` }),
    ]);
    await s.approve("dan");
    await s.approve("ben");
    expect((await s.document()).review.status).toBe("approved");
  });

  test("48 hours without a decision escalates, and an escalated approval can still be decided", async () => {
    const s = await setup(["ana"]);
    await advance(s.t, ESCALATE_AFTER_MS + 60_000, 60_000);
    expect((await s.decisionOf("ana"))!.decision).toEqual({
      status: "escalated",
      approverId: "ana",
      escalatedAt: expect.any(Number),
    });
    expect(await s.notifications("olivia")).toMatchObject([{ text: `ana hasn't decided on "Q3 budget" in 48 hours.` }]);
    await s.approve("ana");
    expect((await s.document()).review.status).toBe("approved");
  });
});
