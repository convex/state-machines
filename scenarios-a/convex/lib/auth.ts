import { ConvexError } from "convex/values";
import type { Auth } from "convex/server";

// Who's asking. v3 has no `actor` option: guards read `ctx.auth` like any
// query, so a caller can't name someone else. Roles come from a `roles` claim.
export type Actor = { id: string; roles: string[] };

/** The signed-in user, or null: what a guard checks. */
export async function identityOf(ctx: { auth: Auth }): Promise<Actor | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  const roles = identity.roles;
  return { id: identity.subject, roles: Array.isArray(roles) ? roles.map(String) : [] };
}

/** The signed-in user, for endpoints: no one signed in is an error. */
export async function actorOf(ctx: { auth: Auth }): Promise<Actor> {
  const actor = await identityOf(ctx);
  if (!actor) throw new ConvexError({ code: "UNAUTHENTICATED", message: "Sign in first." });
  return actor;
}
