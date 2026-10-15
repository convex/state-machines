import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../machines";
import { subscription } from "./subscription";

// Compile-time checks for scenario 2. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const row: Doc<"subscriptions">;
type Kind = (typeof subscription)["~types"]["kind"];
type Effects = typeof subscription.implementation.effects;

export async function writes() {
  if (row.state.kind !== "active") return;
  // @ts-expect-error a plan change that skips the machine, and its proration
  await ctx.db.patch("subscriptions", row._id, { state: { ...row.state, plan: "pro" } });
  // Not caught: `providerEventAt` is app data, and a time in the future here
  // makes the `newer` guard refuse every webhook until then.
  await ctx.db.patch("subscriptions", row._id, { providerEventAt: Date.now() + 86_400_000 });
}

// `plan` is in every member, so an effect that enters a state has to carry
// it, and one that forgets is an error. The cost: each effect repeats it.
// @ts-expect-error plan is missing from active's data
export const forgetsPlan: Effects["startPeriod"] = async () => ({ periodStart: 1, periodEnd: 2 });

// Staying put takes a partial update.
export const switchesPlan: Effects["switchTrialPlan"] = async (_ctx, { event }) => ({ plan: event.plan });

// Not caught: `renew` both stays in active and enters it from `owing`, and
// its return type is the union of the two, so a partial (or nothing at all)
// passes for the entry too. It fails at runtime, on the schema's validator
// (subscription.test.ts).
export const partialRenew: Effects["renew"] = async (_ctx, { event }) => ({
  periodStart: event.periodStart,
  periodEnd: event.periodEnd,
});
export const emptyRenew: Effects["renew"] = async () => {};

// Not caught: a spread of the old state into another state. The library
// strips `kind`, so this is fine when staying put, but entering `charging`
// from `past_due` it also carries `nextRetryAt`, which charging doesn't
// have. Spreads skip excess-property checks; the schema refuses it at runtime.
export const spreadRetry: Effects["retryCharge"] = async (_ctx, { state }) => ({ ...state });

// The migration: a record over every state is where adding `grace`
// stops the build, in app code the machine can't see.
export const accessBeforeGrace = {
  trialing: true,
  active: true,
  past_due: true,
  charging: true,
  paused: false,
  canceled: false,
  // @ts-expect-error grace is missing
} satisfies Record<Kind, boolean>;
