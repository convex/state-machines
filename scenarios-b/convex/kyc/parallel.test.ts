import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { machines } from "../machines";
import { advance, codeOf, initConvexTest, asInternal, timersOf } from "../test.setup";
import { LINK_MS } from "./kyc";
import { access, onboarding } from "./parallel";

// Scenario 9 the other way (parallel.ts): suspension as a second machine on
// the row. Compare kyc.test.ts's "suspension, and going back to where it was".

type UserEvent = (typeof onboarding)["events"]["user"]["type"];
type ProviderEvent = (typeof onboarding)["events"]["server"]["type"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const USER = { subject: "user_mia" };
const ADMIN = { subject: "admin_1", role: "admin" };

async function setup() {
  const t = initConvexTest();
  // One event starts both machines on the row, each in its own start state.
  const created = await t.withIdentity(USER).run((ctx) => onboarding.create(ctx, { email: "mia@example.com", subject: USER.subject }, { type: "SIGN_UP" }));
  if (created.status !== "done") throw new Error(`Not signed up: ${JSON.stringify(created)}`);
  const id = created.id;
  const row = async () => (await t.run((ctx) => ctx.db.get("members", id)))!;
  const user = (event: UserEvent) => t.withIdentity(USER).run((ctx) => onboarding.send(ctx, id, event));
  // The provider's results are server events, as in kyc.ts.
  const provider = (event: ProviderEvent) => t.run(async (ctx) => onboarding.send(await asInternal(machines, ctx), id, event));
  const admin = t.withIdentity(ADMIN);
  const suspend = () => admin.run((ctx) => access.send(ctx, id, { type: "SUSPEND", reason: "Chargeback" }));
  const lift = () => admin.run((ctx) => access.send(ctx, id, { type: "LIFT" }));
  return { t, id, row, user, provider, suspend, lift };
}

describe("suspension as a second machine on the row", () => {
  test("resending moves the deadline and the old expiry never wins", async () => {
    const m = await setup();
    await advance(m.t, 10 * 60_000);
    expect((await m.user({ type: "RESEND" })).status).toBe("done");
    expect(await timersOf(m.t, "onboarding", m.id)).toEqual([{ event: "LINK_EXPIRED", dueAt: Date.now() + LINK_MS }]);
    await advance(m.t, 10 * 60_000);
    expect((await m.row()).onboardingState.kind).toBe("email_unverified");
    await advance(m.t, 5 * 60_000);
    expect((await m.row()).onboardingState).toEqual({ kind: "link_expired", resends: 1 });
  });

  test("starts with the row, and suspending doesn't move onboarding", async () => {
    const m = await setup();
    expect(await m.row()).toMatchObject({ onboardingState: { kind: "email_unverified" }, accessState: { kind: "active" } });
    const before = (await m.row()).onboardingState;
    await m.suspend();
    expect(await m.row()).toMatchObject({ onboardingState: before, accessState: { kind: "suspended", reason: "Chargeback" } });
    // Only an admin can: the role's check, before any guard.
    expect(await m.t.withIdentity(USER).run((ctx) => access.send(ctx, m.id, { type: "LIFT" }))).toMatchObject({
      code: "NOT_ALLOWED",
      reasons: ["Only an admin can do that."],
    });
  });

  test("the user's own steps are refused with a reason, while the provider's result still lands", async () => {
    const m = await setup();
    const link = (await m.row()).onboardingState;
    if (link.kind !== "email_unverified") throw new Error("No link.");
    await m.user({ type: "VERIFY_EMAIL", token: link.token });

    await m.suspend();
    expect(await m.user({ type: "START_IDENTITY" })).toMatchObject({ status: "rejected", reasons: ["The account is suspended."] });
    const steps = (await m.t.withIdentity(USER).run((ctx) => onboarding.inspect(ctx, m.id)))!;
    expect(steps.events.find((step) => step.event === "START_IDENTITY")).toMatchObject({ allowed: false, reasons: ["The account is suspended."] });
    await m.lift();
    await m.user({ type: "START_IDENTITY" });
    const pending = (await m.row()).onboardingState;
    if (pending.kind !== "identity_pending") throw new Error("Not pending.");

    await m.suspend();
    // No user can send the result, suspended or not.
    expect(await codeOf(m.user({ type: "IDENTITY_APPROVED", inquiryId: pending.inquiryId } as never))).toBe("INTERNAL_ONLY");
    const approve = makeFunctionReference<"mutation", { id: typeof m.id; inquiryId: string }>("writes.fixture:approveMember");
    expect(await codeOf(m.t.withIdentity(USER).mutation(approve, { id: m.id, inquiryId: pending.inquiryId }))).toBe("INTERNAL_ONLY");
    expect((await m.row()).onboardingState.kind).toBe("identity_pending");
    // No `suspended` copy of identity_pending's transitions, and no second index.
    expect((await m.provider({ type: "IDENTITY_APPROVED", inquiryId: pending.inquiryId })).status).toBe("done");
    expect((await m.row()).onboardingState.kind).toBe("verified");
    // Lifting is one step, whatever onboarding did meanwhile.
    expect((await m.lift()).status).toBe("done");
    expect((await m.row()).accessState).toEqual({ kind: "active" });
  });

  test("blocks a user step only where the rule says `active`", async () => {
    const m = await setup();
    await m.suspend();
    const token = (await m.row()).onboardingState;
    if (token.kind !== "email_unverified") throw new Error("No link.");
    expect(await m.user({ type: "VERIFY_EMAIL", token: token.token })).toMatchObject({ status: "rejected", reasons: ["The account is suspended."] });
    // The link's timer runs on while suspended: a different answer from
    // kyc.ts, where suspending cancels it and lifting starts a fresh one.
    await advance(m.t, LINK_MS);
    expect((await m.row()).onboardingState.kind).toBe("link_expired");
  });
});
