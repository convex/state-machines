import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { internalMutation as rawInternalMutation, mutation as rawMutation } from "./_generated/server";
import { publicCtx, serverCtx } from "./machines";

// The app's mutation builders. App code imports these, not the ones in
// ./_generated/server (a lint rule says so).
//
// Both give a `ctx.db` that can't write a machine's state (`projects.state`,
// `versions.state`): a compile error, and if something gets past the types,
// STATE_WRITE_OUTSIDE_MACHINE at runtime. The machines write through the db
// underneath.
//
// Only `internalMutation`'s ctx can send a machine's server events (the
// pipeline's SUCCEEDED, a webhook's result): a public endpoint can't, at
// compile time or at runtime (SERVER_EVENT). Actions, webhooks and scheduled
// work reach the machines through an internalMutation.
export const mutation = customMutation(rawMutation, customCtx(publicCtx));
export const internalMutation = customMutation(rawInternalMutation, customCtx(serverCtx));
