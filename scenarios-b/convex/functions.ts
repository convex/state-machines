import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import { internalMutation as rawInternalMutation, mutation as rawMutation } from "./_generated/server";
import { publicCtx, serverCtx } from "./machines";

// The app's mutation builders, as in the root's convex/functions.ts. Both
// give a `ctx.db` that can't write any machine's state field: a compile
// error, and STATE_WRITE_OUTSIDE_MACHINE at runtime if something gets past
// the types. Only `internalMutation`'s ctx can send server events (a
// payment, the identity provider's result), so a public endpoint can't, at
// compile time or at runtime (SERVER_EVENT).
export const mutation = customMutation(rawMutation, customCtx(publicCtx));
export const internalMutation = customMutation(rawInternalMutation, customCtx(serverCtx));
