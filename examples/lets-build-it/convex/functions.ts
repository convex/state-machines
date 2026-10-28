import type { DataModel } from "./_generated/dataModel";
import type { AppCtx } from "@convex-dev/state-machines";
import { machines } from "./machines";

// The app's builders, which the catalog makes from Convex's raw ones
// (convex/machines.ts). App code imports these, not the ones in
// ./_generated/server (a lint rule says so).
//
// Both give a `ctx.db` that can't write a machine's state (`projects.state`,
// `versions.state`), delete a machine's row, or touch the library's tables: a
// compile error, and if something gets past the types,
// STATE_WRITE_OUTSIDE_MACHINE at runtime. The machines write through the db
// underneath. And a machine step that throws once it has begun writing fails
// the mutation, even if the handler catches its error: its half-done writes
// never commit.
//
// The internal ones' ctx also carries the internal brand, which `server`
// events (the pipeline's SUCCEEDED), server start events and purge need, and
// which the operator's reads (failedTimers) need from a query. Only these
// builders add it, and clients can't call internal functions.
export const { mutation, internalMutation, internalQuery } = machines;

/** The ctx of the app's mutations and of effects. */
export type MutationCtx = AppCtx<DataModel>;
