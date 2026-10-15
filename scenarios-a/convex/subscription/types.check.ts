import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { subscription } from "./subscription";

// Compile-time checks for scenario 2. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const row: Doc<"subscriptions">;
type Status = (typeof subscription)["~types"]["status"];

export async function writes() {
  if (row.billing.status !== "active") return;
  // @ts-expect-error a plan change that skips the machine, and its proration
  await ctx.db.patch("subscriptions", row._id, { billing: { ...row.billing, plan: "pro" } });
  // @ts-expect-error the rev belongs to the machine too
  await ctx.db.patch("subscriptions", row._id, { billingRev: row.billingRev + 1 });
  // Not caught: `providerEventAt` is app data, and a time in the future here
  // makes the `newer` guard refuse every webhook until then.
  await ctx.db.patch("subscriptions", row._id, { providerEventAt: Date.now() + 86_400_000 });
}

// `plan` is in every member, so every effect has to carry it forward, and
// one that forgets is an error. The cost: each effect repeats it.
type Renew = typeof subscription.implementation.effects.renew;
// @ts-expect-error plan is missing from active's data
export const forgetsPlan: Renew = async (_ctx, { event }) => ({
  periodStart: event.periodStart,
  periodEnd: event.periodEnd,
});

// The migration: a status map over every state is where adding `grace`
// stops the build, in app code the machine can't see.
export const accessBeforeGrace = {
  trialing: true,
  active: true,
  past_due: true,
  charging: true,
  paused: false,
  canceled: false,
  // @ts-expect-error grace is missing
} satisfies Record<Status, boolean>;
