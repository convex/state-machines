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
  await ctx.db.patch("subscriptions", row._id, { state: { kind: "trialing" } });
  // v4's answer to shared data loses protection: this skips proration.
  await ctx.db.patch("subscriptions", row._id, { plan: "pro" });
  // A future timestamp can still make newer refuse every webhook until then.
  await ctx.db.patch("subscriptions", row._id, { providerEventAt: Date.now() + 86_400_000 });
}

// v3's shared-effect hole is closed: renew stays active and also enters it.
// @ts-expect-error every effect returns kind and all the target's data
export const partialRenew: Effects["renew"] = async () => ({ periodStart: 1, periodEnd: 2 });
// @ts-expect-error no return isn't a whole state
export const emptyRenew: Effects["renew"] = async () => {};
// @ts-expect-error a whole state still needs periodEnd
export const missingPeriodEnd: Effects["renew"] = async () => ({ kind: "active", periodStart: 1 });
export const switchesPlan: Effects["switchPlan"] = async (_ctx, { state }) => state;

// v5 rejects another state's fields even when they arrive through a spread.
// @ts-expect-error nextRetryAt belongs to past_due, not charging
export const spreadRetry: Effects["retryCharge"] = async (_ctx, { state }) => ({ ...state, kind: "charging" });

// A record over all states catches app code that hasn't handled a migration.
export const accessBeforeGrace = {
  trialing: true,
  active: true,
  past_due: true,
  charging: true,
  paused: false,
  canceled: false,
  // @ts-expect-error grace is missing
} satisfies Record<Kind, boolean>;

// An unknown field through a spread still compiles; runtime validation is required.
export const unknownSpread: Effects["retryCharge"] = async (_ctx, { state }) => {
  const extra = { surprise: true };
  return { ...extra, kind: "charging", invoiceId: state.invoiceId, failedAt: state.failedAt, retries: state.retries };
};
