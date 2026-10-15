import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Id } from "../_generated/dataModel";
import { advance, initConvexTest } from "../test.setup";
import { LINK_MS, newToken } from "./kyc";
import { access, onboarding } from "./parallel";

// Scenario 9 the other way (parallel.ts): suspension as a second machine on
// the row. Compare kyc.test.ts's "suspension, and going back to where it was".

type OnboardingEvent = Parameters<typeof onboarding.send>[2];

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const ADMIN = { actor: { id: "admin", roles: ["admin"] } };

async function setup() {
  const t = initConvexTest();
  const id = await t.run((ctx) => onboarding.create(ctx, { email: "mia@example.com" }, { token: newToken(), resends: 0 }));
  const row = async () => (await t.run((ctx) => ctx.db.get("members", id)))!;
  const user = (event: OnboardingEvent) => t.run((ctx) => onboarding.send(ctx, id, event, { actor: { id } }));
  const provider = (event: OnboardingEvent) =>
    t.run((ctx) => onboarding.send(ctx, id, event, { actor: { id: "provider" } }));
  const suspend = () => t.run((ctx) => access.send(ctx, id, { type: "SUSPEND", reason: "Chargeback" }, ADMIN));
  const lift = () => t.run((ctx) => access.send(ctx, id, { type: "LIFT" }, ADMIN));
  return { t, id: id as Id<"members">, row, user, provider, suspend, lift };
}

describe("suspension as a second machine on the row", () => {
  test("starts with the row, and suspending doesn't move onboarding", async () => {
    const m = await setup();
    expect(await m.row()).toMatchObject({ onboarding: { status: "email_unverified" }, access: { status: "active" } });
    const before = (await m.row()).onboarding;
    await m.suspend();
    expect(await m.row()).toMatchObject({ onboarding: before, access: { status: "suspended", reason: "Chargeback" } });
  });

  test("the user's own steps are refused with a reason, while the provider's result still lands", async () => {
    const m = await setup();
    const link = (await m.row()).onboarding;
    if (link.status !== "email_unverified") throw new Error("No link.");
    await m.user({ type: "VERIFY_EMAIL", token: link.token });

    await m.suspend();
    expect(await m.user({ type: "START_IDENTITY" })).toMatchObject({
      status: "rejected",
      reasons: ["The account is suspended."],
    });
    const steps = (await m.t.run((ctx) => onboarding.inspect(ctx, m.id, { actor: { id: m.id } })))!;
    expect(steps.events.find((step) => step.event === "START_IDENTITY")).toMatchObject({
      allowed: false,
      reasons: ["The account is suspended."],
    });
    await m.lift();
    await m.user({ type: "START_IDENTITY" });
    const pending = (await m.row()).onboarding;
    if (pending.status !== "identity_pending") throw new Error("Not pending.");

    await m.suspend();
    // No `suspended` copy of identity_pending's transitions, and no second index.
    expect((await m.provider({ type: "IDENTITY_APPROVED", inquiryId: pending.inquiryId })).status).toBe("transitioned");
    expect((await m.row()).onboarding.status).toBe("verified");
    // Lifting is one step, whatever onboarding did meanwhile.
    expect((await m.lift()).status).toBe("transitioned");
    expect((await m.row()).access).toEqual({ status: "active" });
  });

  test("blocks a user step only where the rule says `active`", async () => {
    const m = await setup();
    await m.suspend();
    const token = (await m.row()).onboarding;
    if (token.status !== "email_unverified") throw new Error("No link.");
    expect(await m.user({ type: "VERIFY_EMAIL", token: token.token })).toMatchObject({
      status: "rejected",
      reasons: ["The account is suspended."],
    });
    // The link's timer runs on while suspended: a different answer from
    // kyc.ts, where suspending drops it and lifting starts a fresh one.
    await advance(m.t, LINK_MS);
    expect((await m.row()).onboarding.status).toBe("link_expired");
  });
});
