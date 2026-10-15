import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "../_generated/api";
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
const ADMIN = { subject: "admin_1", role: "admin" };

async function setup() {
  const t = initConvexTest();
  const userId = await t.mutation(api.kyc.functions.signUp, { email: "mia@example.com" });
  const asUser = t.withIdentity({ subject: userId });
  const asAdmin = t.withIdentity(ADMIN);
  const send = (event: KycEvent, admin = false) =>
    (admin ? asAdmin : asUser).mutation(api.kyc.functions.send, { userId, event: event as never });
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
  const timers = () => t.run((ctx) => ctx.runQuery(components.machineStore.timers.list, { machine: "kyc", subject: userId }));
  const verifyEmail = async () => sendAll({ type: "VERIFY_EMAIL", token: await token() });
  return { t, userId, asUser, asAdmin, send, sendAll, admin, row, state, token, inquiry, webhook, timers, verifyEmail };
}

describe("email", () => {
  test("the latest link verifies it", async () => {
    const k = await setup();
    expect(await k.state()).toEqual({ kind: "email_unverified", token: expect.any(String), resends: 0 });
    expect(await k.timers()).toMatchObject([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
    expect(await k.send({ type: "VERIFY_EMAIL", token: "guess" })).toMatchObject({
      status: "rejected",
      reasons: ["That link isn't the latest one."],
    });
    await k.verifyEmail();
    expect(await k.state()).toEqual({ kind: "email_verified", verifiedAt: Date.now() });
  });

  test("a link works for 15 minutes, and a resend starts a new 15 with a new link", async () => {
    const k = await setup();
    const old = await k.token();
    await advance(k.t, 10 * 60_000);
    await k.sendAll({ type: "RESEND" });
    // RESEND goes back into the same state, so the old timer goes and a new one starts.
    expect(await k.state()).toMatchObject({ resends: 1 });
    expect(await k.timers()).toMatchObject([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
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
    expect((await k.webhook("evt_1", "approved")).status).toBe("done");
    expect(await k.state()).toEqual({ kind: "verified", inquiryId, verifiedAt: Date.now() });
    expect((await k.webhook("evt_1", "approved")).status).toBe("duplicate");
  });

  test("a user can't approve themselves: v2's worst finding, now impossible by construction", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    const inquiryId = await k.inquiry();
    // v2: the public endpoint took IDENTITY_APPROVED, and only an actor guard
    // (missing from the first version) stopped it. Now the endpoint's
    // validator is the machine's public events, which don't include it...
    expect(await codeOf(k.send({ type: "IDENTITY_APPROVED", inquiryId }))).toMatch(/Validator error/);
    // ...a public mutation that calls the machine directly is refused at
    // runtime (and is a compile error: scenarios.check.ts)...
    expect(await codeOf(k.t.run((ctx) => kyc.send(ctx as never, k.userId, { type: "IDENTITY_APPROVED", inquiryId })))).toBe(
      "SERVER_EVENT",
    );
    // ...and inspect lists it as the server's, so no page offers it.
    const steps = (await k.asUser.query(api.kyc.functions.nextSteps, { userId: k.userId }))!;
    expect(steps.events.find((step) => step.event === "IDENTITY_APPROVED")).toMatchObject({ caller: "server" });
    expect((await k.state()).kind).toBe("identity_pending");
  });

  test("a rejection can be appealed once", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.sendAll({ type: "START_IDENTITY" });
    await k.webhook("evt_1", "declined");
    expect(await k.state()).toMatchObject({ kind: "rejected", reason: "Blurry photo", appealed: false });
    await k.sendAll({ type: "APPEAL", message: "It's me, honest" });
    expect(await k.send({ type: "DENY_APPEAL" })).toMatchObject({ reasons: ["Only an admin can do that."] });
    await k.admin({ type: "DENY_APPEAL" });
    expect(await k.state()).toMatchObject({ kind: "rejected", appealed: true });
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
    expect(await k.state()).toEqual({ kind: "suspended", reason: "Chargeback", suspendedAt: Date.now(), resume: verified });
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

  test("suspending keeps the link's state as it is, and lifting gives the link a fresh 15 minutes", async () => {
    const k = await setup();
    const link = await k.state();
    await advance(k.t, 10 * 60_000);
    await k.admin(SUSPEND);
    // The timer isn't part of the state, so `resume: state` is the whole of
    // it (v2 had to drop the timer by hand, and only the schema noticed when
    // it didn't). Leaving the state cancelled the timer.
    expect(await k.state()).toMatchObject({ kind: "suspended", resume: link });
    expect(await k.timers()).toEqual([]);
    await advance(k.t, 60 * 60_000);
    expect((await k.state()).kind).toBe("suspended");
    await k.admin(LIFT);
    // As XState's history state would: the state is entered again, so its
    // timer starts again. The same link works.
    expect(await k.state()).toEqual(link);
    expect(await k.timers()).toMatchObject([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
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
    expect(await k.state()).toMatchObject({
      kind: "suspended",
      resume: { kind: "verified", inquiryId, verifiedAt: Date.now() },
    });
    await k.admin(LIFT);
    expect(await k.state()).toEqual({ kind: "verified", inquiryId, verifiedAt: Date.now() });
  });

  test("inspect says where LIFT would go, and who may", async () => {
    const k = await setup();
    await k.verifyEmail();
    await k.admin(SUSPEND);
    const lift = async (as: typeof k.asUser) =>
      (await as.query(api.kyc.functions.nextSteps, { userId: k.userId }))!.events.find((step) => step.event === "LIFT");
    expect(await lift(k.asAdmin)).toMatchObject({ allowed: true, to: "email_verified" });
    // Seven branches, each blocked by the same admin guard: the reasons dedupe.
    expect(await lift(k.asUser)).toMatchObject({ allowed: false, reasons: ["Only an admin can do that."] });
  });

  test("an agent's shortcuts, suspending or lifting by writing the state, are refused", async () => {
    const k = await setup();
    await k.verifyEmail();
    const verified = await k.state();
    const write = (value: unknown) => k.t.mutation(patch, { table: "users", id: k.userId, value });
    expect(await codeOf(write({ state: { kind: "suspended", reason: "x", suspendedAt: 0, resume: verified } }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
    // A new optional field isn't the machine's, so the runtime guard doesn't
    // stop it: the `suspended?: boolean` an agent would add gets through
    // (the lint rule refuses it in the schema).
    expect(await codeOf(write({ email: "mia@example.org" }))).toBe("ok");
  });
});

// For the README: the history state as data costs a branch and a guard per
// state it can return to, and now one effect for all of them.
test("the history pattern's size", () => {
  const { manifest } = kyc;
  const suspended = manifest.transitions.filter((item) => item.from === "suspended" || item.to === "suspended");
  expect(manifest.transitions.filter((item) => item.event === "LIFT")).toHaveLength(7);
  expect(suspended).toHaveLength(10);
  expect(Object.keys(manifest.guards).filter((name) => name.startsWith("was_") || name === "resumesPending")).toHaveLength(8);
  expect(new Set(suspended.map((item) => item.effect))).toEqual(new Set(["suspend", "resume", "resultMeanwhile"]));
});
