import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import type { AppCtx } from "../../convex/lib/machine";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation as rawInternalMutation, mutation as rawMutation } from "./_generated/server";
import { machines } from "./machines";

// The app's mutation builders, as in the root's convex/functions.ts. Both
// give a `ctx.db` that can't write any machine's state field, delete a
// machine's row or touch the library's tables: a compile error, and
// STATE_WRITE_OUTSIDE_MACHINE at runtime if something gets past the types.
//
// Server events (a payment, the identity provider's result) are sent with
// `sendServer`, which only the lint rule keeps inside internalMutations
// (eslint.config.js). v3's public ctx couldn't send them at all.
export const mutation = customMutation(rawMutation, customCtx(machines.guard));
export const internalMutation = customMutation(rawInternalMutation, customCtx(machines.guard));

/** The ctx of the app's mutations and of effects. */
export type MutationCtx = AppCtx<DataModel>;
