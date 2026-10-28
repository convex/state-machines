import type { AppCtx } from "@convex-dev/state-machines";
import type { DataModel } from "./_generated/dataModel";
import { machines } from "./machines";

// The app's mutation builders, as in the root's convex/functions.ts. Both
// give a `ctx.db` that can't write any machine's state field or its timers,
// or delete a machine's row: a compile error, and
// STATE_WRITE_OUTSIDE_MACHINE at runtime if something gets past the types.
//
// The internal builder brands its ctx for server events and purge. Both
// builders rethrow a caught machine error so partial steps cannot commit.
export const { mutation, internalMutation, internalQuery } = machines;

/** The ctx of the app's mutations and of effects. */
export type MutationCtx = AppCtx<DataModel>;
