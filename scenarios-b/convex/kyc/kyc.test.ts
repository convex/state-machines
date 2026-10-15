import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { advance, codeOf, initConvexTest } from "../test.setup";
import { kyc, LINK_MS, MAX_RESENDS } from "./kyc";

// Scenario 9: email, identity, appeal, and an admin's suspension that comes
// back to the state it interrupted, on convex-test's fake clock.

type KycEvent = Parameters<typeof kyc.send>[2];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const SUSPEND = { type: "SUSPEND", reason: "Chargeback" } as const;
const LIFT = { type: "LIFT" } as const;

async function setup() {
  const t = initConvexTest();
  const userId = await t.mutation(api.kyc.functions.signUp, { email: "mia@example.com" });
  const send = (event: KycEvent, admin = false) => t.mutation(api.kyc.functions.send, { userId, event, admin });
  const sendAll = async (...events: KycEvent[]) => {
    for (const event of events) expect((await send(event)).status, event.type).toBe("transitioned");
  };
  const admin = async (event: KycEvent) => expect((await send(event, true)).status, event.type).toBe("transitioned");
  const row = async () => (await t.run((ctx) => ctx.db.get("users", userId)))!;
  const state = async () => (await row()).kyc;
  const token = async () => {
    const now = await state();
    if (now.status !== "email_unverified") throw new Error(`No link: ${now.status}`);
    return now.token;
  };
  const inquiry = async () => {
    const now = await state();
    if (!("inquiryId" in now)) throw new Error(`No inquiry: ${now.status}`);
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
  const verifyEmail = async () => sendAll({ type: "VERIFY_EMAIL", token: await token() });
  return { t, userId, send, sendAll, admin, row, state, token, inquiry, webhook, verifyEmail };
}

describe("email", () => {
  test("the latest link verifies it", async () => {
    const k = await setup();
    expect(await k.state()).toEqual({
      status: "email_unverified",
      token: expect.any(String),
      resends: 0,
      timer: { job: expect.any(String), dueAt: Date.now() + LINK_MS, attempt: 0 },
    });
    expect(await k.send({ type: "VERIFY_EMAIL", token: "guess" })).toMatchObject({
      status: "rejected",
      reasons: ["That link isn't the latest one."],
    });
    await k.verifyEmail();
    expect(await k.state()).toEqual({ status: "email_verified", verifiedAt: Date.now() });
  });

  test("a link works for 15 minutes, and a resend starts a new 15 with a new link", async () => {
    const k = await setup();
    const old = await k.token();
    await advance(k.t, 10 * 60_000);
    await k.sendAll({ type: "RESEND" });
    // RESEND goes back into the same state, so the old timer goes and a new one starts.
    expect(await k.state()).toMatchObject({ resends: 1, timer: { dueAt: Date.now() + LINK_MS } });
    expect((await k.send({ type: "VERIFY_EMAIL", token: old })).status).toBe("rejected");

    await advance(k.t, 10 * 60_000);
    expect((await k.state()).status).toBe("email_unverified");
    await advance(k.t, 5 * 60_000);
    expect(await k.state()).toEqual({ status: "link_expired", resends: 1 });
    await k.sendAll({ type: "RESEND" });
    expect(await k.state()).toMatchObject({ status: "email_unverified", resends: 2 });
  });

  test(`a link can be resent ${MAX_RESENDS} times`, async () => {
    const k = await setup();
    for (let index = 0; index < MAX_RESENDS; index++) await k.sendAll({ type: "RESEND" });
    expect(await k.send({ type: "RESEND" })).toMatchObject({
      status: "rejected",
      reasons: [`The link was already sent ${MAX_RESENDS + 1} times.`],
    });
  });
});

describe("identity", () => {
  test("the provider's webhook approves it, and a redelivery is a duplicate", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    const inquiryId = await k.inquiry();
    expect(await codeOf(k.webhook("evt_0", "approved", "inq_someone_else"))).toBe("UNKNOWN_INQUIRY");
    // The webhook's events are caller events, so the public endpoint takes
    // them too. Only the actor guard stops a user approving themselves.
    expect(await k.send({ type: "IDENTITY_APPROVED", inquiryId })).toMatchObject({
      status: "rejected",
      reasons: ["Only the identity provider can report a result."],
    });

    expect((await k.webhook("evt_1", "approved")).status).toBe("transitioned");
    expect(await k.state()).toEqual({ status: "verified", inquiryId, verifiedAt: Date.now() });
    expect((await k.webhook("evt_1", "approved")).status).toBe("duplicate");
  });

  test("a rejection can be appealed once", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    await k.webhook("evt_1", "declined");
    expect(await k.state()).toMatchObject({ status: "rejected", reason: "Blurry photo", appealed: false });
    await k.sendAll({ type: "APPEAL", message: "It's me, honest" });
    expect(await k.send({ type: "DENY_APPEAL" })).toMatchObject({ reasons: ["Only an admin can do that."] });
    await k.admin({ type: "DENY_APPEAL" });
    expect(await k.state()).toMatchObject({ status: "rejected", appealed: true });
    expect(await k.send({ type: "APPEAL", message: "Again" })).toMatchObject({
      reasons: ["This decision was already appealed."],
    });
  });
});

describe("suspension, and going back to where it was", () => {
  test("an admin suspends from any state, and lifting restores that state and its data", async () => {
    const k = await setup();
    expect(await k.send(SUSPEND)).toMatchObject({ status: "rejected", reasons: ["Only an admin can do that."] });

    await k.verifyEmail();
    const verified = await k.state();
    await k.admin(SUSPEND);
    expect(await k.state()).toEqual({
      status: "suspended",
      reason: "Chargeback",
      suspendedAt: Date.now(),
      resume: verified,
    });
    // Nothing else gets in while suspended.
    expect(await k.send({ type: "START_IDENTITY" })).toMatchObject({ code: "not_accepted" });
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

  test("lifting a suspension that interrupted the email link gives the link a fresh 15 minutes", async () => {
    const k = await setup();
    const token = await k.token();
    await advance(k.t, 10 * 60_000);
    await k.admin(SUSPEND);
    // Leaving the state dropped its timer, so the link doesn't expire while suspended.
    await advance(k.t, 60 * 60_000);
    expect((await k.state()).status).toBe("suspended");
    await k.admin(LIFT);
    // As XState's history state would: the state is entered again, so its
    // `after` starts again. The same link works.
    expect(await k.state()).toMatchObject({ status: "email_unverified", token, timer: { dueAt: Date.now() + LINK_MS } });
    await advance(k.t, LINK_MS);
    expect((await k.state()).status).toBe("link_expired");
  });

  test("the provider's result while suspended changes where lifting goes", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    const inquiryId = await k.inquiry();
    await k.admin(SUSPEND);
    // The webhook finds the user by the remembered state's inquiry (a second
    // index), and `suspended` takes it, or the result would be lost.
    expect((await k.webhook("evt_1", "approved", inquiryId)).status).toBe("transitioned");
    expect(await k.state()).toMatchObject({
      status: "suspended",
      resume: { status: "verified", inquiryId, verifiedAt: Date.now() },
    });
    await k.admin(LIFT);
    expect(await k.state()).toEqual({ status: "verified", inquiryId, verifiedAt: Date.now() });
  });

  test("a snapshot that keeps the link's timer type-checks, and only the schema refuses it", async () => {
    const k = await setup();
    // What `suspend` would be without withoutTimer(): the state as it is.
    vi.spyOn(kyc.implementation.effects, "suspend").mockImplementation(async (_ctx, { state, event }) => ({
      reason: event.reason,
      suspendedAt: Date.now(),
      resume: state,
    }));
    expect(await codeOf(k.send(SUSPEND, true))).toMatch(/timer/);
    // From a state without a timer, the same code works.
    await k.verifyEmail();
    expect((await k.send(SUSPEND, true)).status).toBe("transitioned");
  });

  test("inspect says where LIFT would go, and who may", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.admin(SUSPEND);
    const steps = async (admin: boolean) =>
      Object.fromEntries(
        (await k.t.query(api.kyc.functions.nextSteps, { userId: k.userId, admin }))!.events.map((step) => [
          step.event,
          step,
        ]),
      );
    expect((await steps(true)).LIFT).toMatchObject({ allowed: true, to: "email_verified" });
    // Seven branches, each blocked by the same admin guard: the reasons dedupe.
    expect((await steps(false)).LIFT).toMatchObject({ allowed: false, reasons: ["Only an admin can do that."] });
  });

  test("an agent's shortcuts, suspending or lifting by writing the state, are refused", async () => {
    const k = await setup();
    await k.verifyEmail();
    const verified = await k.state();
    const write = (value: unknown) => k.t.mutation(patch, { table: "users", id: k.userId, value });
    expect(
      await codeOf(write({ kyc: { status: "suspended", reason: "x", suspendedAt: 0, resume: verified } })),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await codeOf(write({ kycRev: 0 }))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // A new optional field isn't the machine's, so nothing stops it: the
    // `suspended?: boolean` an agent would add to the row gets through.
    expect(await codeOf(write({ email: "mia@example.org" }))).toBe("ok");
  });
});

// For the README: the history state as data costs a branch, a guard and an
// effect per state it can return to.
test("the history pattern's size", () => {
  const lift = kyc.manifest.transitions.filter((item) => item.event === "LIFT");
  expect(lift).toHaveLength(7);
  expect(Object.keys(kyc.rules.guards ?? {}).filter((name) => name.startsWith("was_"))).toHaveLength(7);
  expect(Object.keys(kyc.rules.effects ?? {}).filter((name) => name.startsWith("resume_"))).toHaveLength(7);
});
