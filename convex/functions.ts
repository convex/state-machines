import { customMutation } from "convex-helpers/server/customFunctions";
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
// underneath. And a machine step that throws fails the mutation, even if the
// handler catches its error: its half-done writes never commit.
//
// The internal one's ctx also carries the internal brand, which `server`
// events (the pipeline's SUCCEEDED), server start events and purge need. Only
// internal functions get it, and clients can't call those.
export const mutation = customMutation(rawMutation, machines.guard);
export const internalMutation = customMutation(rawInternalMutation, machines.internal);

/** The ctx of the app's mutations and of effects. */
export type MutationCtx = AppCtx<DataModel>;
