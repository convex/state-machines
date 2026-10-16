import { callbacks } from "../../capture.setup";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { advance, codeOf, initConvexTest, timersOf } from "../test.setup";
import { kyc, LINK_MS, MAX_RESENDS } from "./kyc";

// Scenario 9: email, identity, appeal, and an admin's suspension that comes
// back to the state it interrupted, on convex-test's fake clock.

type KycEvent = (typeof kyc)["events"]["user"]["type"] | (typeof kyc)["events"]["admin"]["type"];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>("writes.fixture:patch");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const SUSPEND = { type: "SUSPEND", reason: "Chargeback" } as const;
const LIFT = { type: "LIFT" } as const;
const USER = { subject: "user_mia" };
const ADMIN = { subject: "admin_1", role: "admin" };

async function setup() {
  const t = initConvexTest();
  const asUser = t.withIdentity(USER);
  const asAdmin = t.withIdentity(ADMIN);
  const created = await asUser.mutation(api.kyc.functions.signUp, { email: "mia@example.com" });
  if (created.status !== "done") throw new Error(`Not signed up: ${JSON.stringify(created)}`);
  const userId = created.id;
  const send = (event: KycEvent, admin = false) => (admin ? asAdmin : asUser).mutation(api.kyc.functions.send, { userId, event });
  const sendAll = async (...events: KycEvent[]) => {
    for (const event of events) expect((await send(event)).status, event.type).toBe("done");
  };
  const admin = async (event: KycEvent) => expect((await send(event, true)).status, event.type).toBe("done");
  const row = async () => (await t.run((ctx) => ctx.db.get("users", userId)))!;
  const state = async () => (await row()).state;
  const token = async () => {
    const now = await state();
    if (now.kind !== "email_unverified") throw new Error(`No link: ${now.kind}`);
    return now.token;
  };
  const inquiry = async () => {
    const now = await state();
    if (!("inquiryId" in now)) throw new Error(`No inquiry: ${now.kind}`);
    return now.inquiryId;
  };
  // The provider's webhook, with its own event ID.
  const webhook = async (eventId: string, outcome: "approved" | "declined", inquiryId?: string) =>
    t.mutation(internal.kyc.functions.identityResult, {
      eventId,
      inquiryId: inquiryId ?? (await inquiry()),
      outcome,
      ...(outcome === "declined" ? { reason: "Blurry photo" } : {}),
    });
  const timers = () => timersOf(t, "kyc", userId);
  const verifyEmail = async () => sendAll({ type: "VERIFY_EMAIL", token: await token() });
  return { t, userId, asUser, asAdmin, send, sendAll, admin, row, state, token, inquiry, webhook, timers, verifyEmail };
}

describe("email", () => {
  test("the latest link verifies it", async () => {
    const k = await setup();
    expect(await k.state()).toEqual({ kind: "email_unverified", token: expect.any(String), resends: 0, expiresAt: Date.now() + LINK_MS });
    expect(await k.timers()).toEqual([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
    expect(await k.send({ type: "VERIFY_EMAIL", token: "guess" })).toMatchObject({ status: "rejected", reasons: ["That link isn't the latest one."] });
    await k.verifyEmail();
    expect(await k.state()).toEqual({ kind: "email_verified", verifiedAt: Date.now() });
  });

  test("inspect validates payloads and answers guards that do not need input", async () => {
    const k = await setup();
    const steps = (await k.asUser.query(api.kyc.functions.nextSteps, { userId: k.userId }))!.events;
    expect(steps.find((step) => step.event === "VERIFY_EMAIL")).toMatchObject({ allowed: "needs_input" });
    expect(steps.find((step) => step.event === "RESEND")).toMatchObject({ allowed: true });
    expect(await codeOf(k.asUser.run((ctx) => kyc.inspect(ctx, k.userId, [{ type: "VERIFY_EMAIL", token: 17 } as never])))).toBe("INVALID_EVENT");
  });

  test("a link works for 15 minutes, and a resend starts a new 15 with a new link", async () => {
    const k = await setup();
    const old = await k.token();
    await advance(k.t, 10 * 60_000);
    await k.sendAll({ type: "RESEND" });
    // The explicit deadline moves on resend, and remains useful countdown data in v6.
    expect(await k.state()).toMatchObject({ resends: 1 });
    expect(await k.timers()).toEqual([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
    expect((await k.send({ type: "VERIFY_EMAIL", token: old })).status).toBe("rejected");

    await advance(k.t, 10 * 60_000);
    expect((await k.state()).kind).toBe("email_unverified");
    await advance(k.t, 5 * 60_000);
    expect(await k.state()).toEqual({ kind: "link_expired", resends: 1 });
    await k.sendAll({ type: "RESEND" });
    expect(await k.state()).toMatchObject({ kind: "email_unverified", resends: 2 });
  });

  test(`a link can be resent ${MAX_RESENDS} times`, async () => {
    const k = await setup();
    for (let index = 0; index < MAX_RESENDS; index++) await k.sendAll({ type: "RESEND" });
    expect(await k.send({ type: "RESEND" })).toMatchObject({ status: "rejected", reasons: [`The link was already sent ${MAX_RESENDS + 1} times.`] });
  });

  test("only the user can send a user's events: v3 took anyone's", async () => {
    const k = await setup();
    const asSam = k.t.withIdentity({ subject: "user_sam" });
    expect(await asSam.mutation(api.kyc.functions.send, { userId: k.userId, event: { type: "RESEND" } })).toEqual({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only the user themselves can do that."],
    });
    expect((await k.state()).kind).toBe("email_unverified");
  });
});

describe("identity", () => {
  test("the provider's webhook approves it, and a redelivery is a duplicate", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    const inquiryId = await k.inquiry();
    expect(await codeOf(k.webhook("evt_0", "approved", "inq_someone_else"))).toBe("UNKNOWN_INQUIRY");
    expect((await k.webhook("evt_1", "approved")).status).toBe("done");
    expect(await k.state()).toEqual({ kind: "verified", inquiryId, verifiedAt: Date.now() });
    // Stopped at the boundary by the provider's own event ID, in an app table.
    expect(await k.webhook("evt_1", "approved")).toEqual({ status: "duplicate" });
  });

  test("a user can't approve themselves: v2's worst finding, still impossible", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    const inquiryId = await k.inquiry();
    // The endpoint's validator is the user's and the admin's events, which don't include it...
    expect(await codeOf(k.send({ type: "IDENTITY_APPROVED", inquiryId } as never))).toMatch(/Validator error/);
    // ...`send` refuses a server event from anyone (and won't compile: scenarios.check.ts)...
    expect(await codeOf(k.asUser.run((ctx) => kyc.send(ctx, k.userId, { type: "IDENTITY_APPROVED", inquiryId } as never)))).toBe("INTERNAL_ONLY");
    // ...and inspect lists only the caller's role's events, so no page offers it.
    const steps = (await k.asUser.query(api.kyc.functions.nextSteps, { userId: k.userId }))!;
    expect(steps.events.map((step) => step.event)).toEqual(["VERIFY_EMAIL", "RESEND", "START_IDENTITY", "APPEAL"]);
    expect((await k.state()).kind).toBe("identity_pending");
    const approve = makeFunctionReference<"mutation", { id: typeof k.userId; inquiryId: string }>("writes.fixture:approveUser");
    expect(await codeOf(k.asUser.mutation(approve, { id: k.userId, inquiryId }))).toBe("INTERNAL_ONLY");
    expect((await k.state()).kind).toBe("identity_pending");

  });

  test("the internal brand never bypasses an admin's role check", async () => {
    const k = await setup();
    const suspend = makeFunctionReference<"mutation", { id: typeof k.userId }>("writes.fixture:suspendFromInternal");
    expect(await k.t.mutation(suspend, { id: k.userId })).toMatchObject({ status: "rejected", code: "NOT_ALLOWED" });
    expect((await k.state()).kind).toBe("email_unverified");
  });

  test("a rejection can be appealed once, and only an admin decides", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    await k.webhook("evt_1", "declined");
    expect(await k.state()).toMatchObject({ kind: "rejected", reason: "Blurry photo", appealed: false });
    await k.sendAll({ type: "APPEAL", message: "It's me, honest" });
    expect(await k.send({ type: "DENY_APPEAL" })).toMatchObject({ code: "NOT_ALLOWED", reasons: ["Only an admin can do that."] });
    await k.admin({ type: "DENY_APPEAL" });
    expect(await k.state()).toMatchObject({ kind: "rejected", appealed: true });
    expect(await k.send({ type: "APPEAL", message: "Again" })).toMatchObject({ reasons: ["This decision was already appealed."] });
  });
});

describe("suspension, and going back to where it was", () => {
  test("an admin suspends from any state, and lifting restores that state and its data", async () => {
    const k = await setup();
    expect(await k.send(SUSPEND)).toMatchObject({ status: "rejected", reasons: ["Only an admin can do that."] });

    await k.verifyEmail();
    const verified = await k.state();
    await k.admin(SUSPEND);
    expect(await k.state()).toEqual({ kind: "suspended", reason: "Chargeback", suspendedAt: Date.now(), resume: verified });
    // Nothing else gets in while suspended.
    expect(await k.send({ type: "START_IDENTITY" })).toMatchObject({ code: "NOT_ACCEPTED" });
    await k.admin(LIFT);
    expect(await k.state()).toEqual(verified);

    await k.sendAll({ type: "START_IDENTITY" });
    await k.webhook("evt_1", "declined");
    await k.sendAll({ type: "APPEAL", message: "It's me" });
    const appeal = await k.state();
    await k.admin(SUSPEND);
    await k.admin(LIFT);
    expect(await k.state()).toEqual(appeal);
  });

  test("suspending keeps the link's state as it is, and lifting gives the link a fresh 15 minutes", async () => {
    const k = await setup();
    const link = await k.state();
    await advance(k.t, 10 * 60_000);
    await k.admin(SUSPEND);
    // The timer isn't part of the state, so `resume: state` is the whole of
    // it. Leaving the state cancelled the timer.
    expect(await k.state()).toMatchObject({ kind: "suspended", resume: link });
    expect(await k.timers()).toEqual([]);
    await advance(k.t, 60 * 60_000);
    expect((await k.state()).kind).toBe("suspended");
    await k.admin(LIFT);
    // Restore the same link with a fresh deadline, preserving v3's policy.
    expect(await k.state()).toEqual({ ...link, expiresAt: Date.now() + LINK_MS });
    expect(await k.timers()).toEqual([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
    await advance(k.t, LINK_MS);
    expect((await k.state()).kind).toBe("link_expired");
  });

  test("the provider's result while suspended changes where lifting goes", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    const inquiryId = await k.inquiry();
    await k.admin(SUSPEND);
    // The webhook finds the user by the remembered state's inquiry (a second
    // index), and `suspended` takes it, or the result would be lost.
    expect((await k.webhook("evt_1", "approved", inquiryId)).status).toBe("done");
    expect(await k.state()).toMatchObject({ kind: "suspended", resume: { kind: "verified", inquiryId, verifiedAt: Date.now() } });
    await k.admin(LIFT);
    expect(await k.state()).toEqual({ kind: "verified", inquiryId, verifiedAt: Date.now() });
  });

  test("inspect says where LIFT would go, and only an admin sees it", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.admin(SUSPEND);
    const lift = async (as: typeof k.asUser) => (await as.query(api.kyc.functions.nextSteps, { userId: k.userId }))!.events.find((step) => step.event === "LIFT");
    expect(await lift(k.asAdmin)).toMatchObject({ allowed: true, to: "email_verified" });
    // v3 listed it for the user too, blocked by isAdmin on all seven branches.
    expect(await lift(k.asUser)).toBeUndefined();
  });

  test("one effect for seven branches: the library refuses a result that isn't the branch's state", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.admin(SUSPEND);
    // The types accept any of the seven states here (scenarios.check.ts). v3
    // relabelled whatever came back; v4 checks the `kind` against the branch.
    vi.spyOn(callbacks(kyc).effects, "resume").mockImplementationOnce(async () => ({ kind: "rejected", inquiryId: "inq", reason: "x", appealed: false }));
    expect(await codeOf(k.send(LIFT, true))).toBe("WRONG_STATE");
    expect((await k.state()).kind).toBe("suspended");
  });

  test("a nested input mutation throws and cannot corrupt the remembered state", async () => {
    const k = await setup();
    await k.admin(SUSPEND);
    const before = await k.state();
    vi.spyOn(callbacks(kyc).effects, "resume").mockImplementationOnce(async (_ctx, { state }) => {
      if (state.resume.kind !== "email_unverified") throw new Error("No remembered link.");
      // Deliberately bypass Readonly: runtime freezing must cover nested data too.
      (state.resume as { resends: number }).resends++;
      return state.resume;
    });
    expect(await codeOf(k.send(LIFT, true))).toMatch(/read only|readonly|not writable/i);
    expect(await k.state()).toEqual(before);
  });

  test("an agent's shortcuts, suspending or lifting by writing the state, are refused", async () => {
    const k = await setup();
    await k.verifyEmail();
    const verified = await k.state();
    const write = (value: unknown) => k.t.mutation(patch, { table: "users", id: k.userId, value });
    expect(await codeOf(write({ state: { kind: "suspended", reason: "x", suspendedAt: 0, resume: verified } }))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // App data isn't the machine's, so the runtime guard doesn't stop it: the
    // `suspended?: boolean` an agent would add gets through at runtime (the
    // lint rule refuses it in the schema).
    expect(await codeOf(write({ email: "mia@example.org" }))).toBe("ok");
  });
});

// For the README: the history state as data costs a branch and a guard per
// state it can return to, one effect for all of them, and now a SUSPEND per
// state too.
test("the history pattern's size", () => {
  const { manifest } = kyc;
  const suspended = manifest.transitions.filter((item) => item.from === "suspended" || item.to === "suspended");
  expect(manifest.transitions.filter((item) => item.event === "LIFT")).toHaveLength(7);
  expect(manifest.transitions.filter((item) => item.event === "SUSPEND")).toHaveLength(7);
  expect(suspended).toHaveLength(16);
  expect(Object.keys(manifest.guards).filter((name) => name.startsWith("was_") || name === "resumesPending")).toHaveLength(8);
  expect(new Set(suspended.map((item) => item.effect))).toEqual(new Set(["suspend", "resume", "resultMeanwhile"]));
});
