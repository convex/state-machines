import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation as rawInternalMutation, mutation as rawMutation } from "./_generated/server";
import type { AppCtx } from "./lib/machine";
import { machines } from "./machines";

// The app's mutation builders. App code imports these, not the ones in
// ./_generated/server (a lint rule says so).
//
// Both give a `ctx.db` that can't write a machine's state (`projects.state`,
// `versions.state`), delete a machine's row, or touch the library's tables: a
// compile error, and if something gets past the types,
// STATE_WRITE_OUTSIDE_MACHINE at runtime. The machines write through the db
// underneath.
//
// Server events (the pipeline's SUCCEEDED) are sent with `sendServer`, which
// a lint rule keeps inside internalMutations. That's a check against
// mistakes, not security: internal functions are what clients can't call.
export const mutation = customMutation(rawMutation, customCtx(machines.guard));
export const internalMutation = customMutation(rawInternalMutation, customCtx(machines.guard));

/** The ctx of the app's mutations and of effects. */
export type MutationCtx = AppCtx<DataModel>;
