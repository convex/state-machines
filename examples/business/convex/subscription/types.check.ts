import type { Code } from "../test.code";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { subscription } from "./subscription";

// Compile-time checks for scenario 2. Nothing runs this file. Each
// expected error must really be an error when this app typechecks.
declare const ctx: MutationCtx;
declare const row: Doc<"subscriptions">;
type Kind = (typeof subscription)["~types"]["kind"];
type Effects = Code<typeof subscription>["effects"];

export async function writes() {
  // @ts-expect-error a state belongs to its machine
  await ctx.db.patch("subscriptions", row._id, { state: { kind: "trialing", trialEndsAt: 1 } });
  // A plain field isn't protected: this skips proration.
  await ctx.db.patch("subscriptions", row._id, { plan: "pro" });
  // A future timestamp makes newer refuse every webhook until then.
  await ctx.db.patch("subscriptions", row._id, { providerEventAt: Date.now() + 86_400_000 });
}

// renew both stays in active and enters it, so it returns the whole state.
// @ts-expect-error every effect returns kind and all the target's data
export const partialRenew: Effects["renew"] = async () => ({ periodStart: 1, periodEnd: 2 });
// @ts-expect-error no return isn't a whole state
export const emptyRenew: Effects["renew"] = async () => {};
// @ts-expect-error a whole state needs periodEnd
export const missingPeriodEnd: Effects["renew"] = async () => ({ kind: "active", periodStart: 1 });
export const switchesPlan: Effects["switchPlan"] = async (_ctx, { state }) => state;

// Another state's fields are refused, even through a spread.
// @ts-expect-error nextRetryAt belongs to past_due, not charging
export const spreadRetry: Effects["retryCharge"] = async (_ctx, { state }) => ({ ...state, kind: "charging", opId: "one" });

// A record over all states catches app code that doesn't handle a new state.
export const accessMissingGrace = {
  trialing: true,
  active: true,
  past_due: true,
  charging: true,
  charge_review: true,
  paused: false,
  canceled: false,
  // @ts-expect-error grace is missing
} satisfies Record<Kind, boolean>;

// An unknown field through a spread compiles. Runtime validation refuses it
// (subscription.test.ts).
export const unknownSpread: Effects["retryCharge"] = async (_ctx, { state }) => {
  const extra = { surprise: true };
  return { ...extra, kind: "charging", opId: "one", invoiceId: state.invoiceId, failedAt: state.failedAt, retries: state.retries };
};
