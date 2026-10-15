import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { internalMutation as rawInternalMutation, mutation as rawMutation } from "./_generated/server";
import { publicCtx, serverCtx } from "./machines";

// The app's mutation builders. App code imports these, not the ones in
// ./_generated/server. Both give a `ctx.db` that can't write any machine's
// state field (a compile error, and STATE_WRITE_OUTSIDE_MACHINE at runtime),
// and only `internalMutation`'s ctx can send a machine's server events: the
// provider's webhooks and the workers' reports.
export const mutation = customMutation(rawMutation, customCtx(publicCtx));
export const internalMutation = customMutation(rawInternalMutation, customCtx(serverCtx));
