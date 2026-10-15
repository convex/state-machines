import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { advance, asServer, codeOf, initConvexTest } from "../test.setup";
import { LINK_MS, newToken } from "./kyc";
import { access, onboarding } from "./parallel";

// Scenario 9 the other way (parallel.ts): suspension as a second machine on
// the row. Compare kyc.test.ts's "suspension, and going back to where it was".

type OnboardingEvent = Parameters<typeof onboarding.send>[2];
type UserEvent = (typeof onboarding)["publicEvents"]["type"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function setup() {
  const t = initConvexTest();
  // One create starts both machines on the row, each in a start state.
  const id = await t.run((ctx) =>
    onboarding.create(ctx, {
      email: "mia@example.com",
      onboardingState: { kind: "email_unverified", token: newToken(), resends: 0 },
      accessState: { kind: "active" },
    }),
  );
  const row = async () => (await t.run((ctx) => ctx.db.get("members", id)))!;
  const user = (event: UserEvent) => t.withIdentity({ subject: id }).run((ctx) => onboarding.send(ctx, id, event));
  // The provider's results are server events, as in kyc.ts.
  const provider = (event: OnboardingEvent) => t.run((ctx) => onboarding.send(asServer(ctx), id, event));
  const admin = t.withIdentity({ subject: "admin_1", role: "admin" });
  const suspend = () => admin.run((ctx) => access.send(ctx, id, { type: "SUSPEND", reason: "Chargeback" }));
  const lift = () => admin.run((ctx) => access.send(ctx, id, { type: "LIFT" }));
  return { t, id: id as Id<"members">, row, user, provider, suspend, lift };
}

describe("suspension as a second machine on the row", () => {
  test("starts with the row, and suspending doesn't move onboarding", async () => {
    const m = await setup();
    expect(await m.row()).toMatchObject({ onboardingState: { kind: "email_unverified" }, accessState: { kind: "active" } });
    const before = (await m.row()).onboardingState;
    await m.suspend();
    expect(await m.row()).toMatchObject({ onboardingState: before, accessState: { kind: "suspended", reason: "Chargeback" } });
    // Only an admin can.
    expect(await m.t.run((ctx) => access.send(ctx, m.id, { type: "LIFT" }))).toMatchObject({
      reasons: ["Only an admin can do that."],
    });
  });

  test("the user's own steps are refused with a reason, while the provider's result still lands", async () => {
    const m = await setup();
    const link = (await m.row()).onboardingState;
    if (link.kind !== "email_unverified") throw new Error("No link.");
    await m.user({ type: "VERIFY_EMAIL", token: link.token });

    await m.suspend();
    expect(await m.user({ type: "START_IDENTITY" })).toMatchObject({
      status: "rejected",
      reasons: ["The account is suspended."],
    });
    const steps = (await m.t.run((ctx) => onboarding.inspect(ctx, m.id)))!;
    expect(steps.events.find((step) => step.event === "START_IDENTITY")).toMatchObject({
      allowed: false,
      reasons: ["The account is suspended."],
    });
    await m.lift();
    await m.user({ type: "START_IDENTITY" });
    const pending = (await m.row()).onboardingState;
    if (pending.kind !== "identity_pending") throw new Error("Not pending.");

    await m.suspend();
    // No user can send the result, suspended or not.
    expect(await codeOf(m.user({ type: "IDENTITY_APPROVED", inquiryId: pending.inquiryId } as never))).toBe("SERVER_EVENT");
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
    expect(await m.user({ type: "VERIFY_EMAIL", token: token.token })).toMatchObject({
      status: "rejected",
      reasons: ["The account is suspended."],
    });
    // The link's timer runs on while suspended: a different answer from
    // kyc.ts, where suspending cancels it and lifting starts a fresh one.
    await advance(m.t, LINK_MS);
    expect((await m.row()).onboardingState.kind).toBe("link_expired");
  });
});
