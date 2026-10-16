import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation as rawInternalMutation, mutation as rawMutation } from "./_generated/server";
import type { AppCtx } from "../../convex/lib/machine";
import { machines } from "./machines";

// The app's mutation builders. App code imports these, not the ones in
// ./_generated/server. Both give a `ctx.db` that can't write any machine's
// state field, insert, replace or delete a machine's row, or touch the
// library's tables (a compile error, and STATE_WRITE_OUTSIDE_MACHINE at
// runtime). The providers' webhooks and the workers' reports are server
// events, sent with `sendServer` from the internal endpoints.
export const mutation = customMutation(rawMutation, customCtx(machines.guard));
export const internalMutation = customMutation(rawInternalMutation, customCtx(machines.guard));

/** The ctx of the app's mutations and of effects. */
export type MutationCtx = AppCtx<DataModel>;
