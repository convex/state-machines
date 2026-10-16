import { ConvexError } from "convex/values";
import type { Auth } from "convex/server";

// Who's asking. The machines' roles check it from `ctx.auth` before any
// guard runs; endpoints read it to fill in a new row's owner. Roles come
// from a `roles` claim.
export type Actor = { id: string; roles: string[] };

/** The signed-in user, or null. */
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

/** A role's check: the signed-in user is the one the row names in `field`. */
export const signedInAs =
  <F extends string>(field: F) =>
  async (ctx: { auth: Auth }, { row }: { row: Record<F, string> }) =>
    (await identityOf(ctx))?.id === row[field];

/** A role's check: the signed-in user has `role` in their `roles` claim. */
export const hasRole = (role: string) => async (ctx: { auth: Auth }) => (await identityOf(ctx))?.roles.includes(role) ?? false;
