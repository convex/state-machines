import { ConvexError } from "convex/values";
import type { Auth } from "convex/server";
import type { Actor } from "../../../convex/lib/machine";

// Who's asking, as the machines' `actor`. Roles come from a `roles` claim.
export async function actorOf(ctx: { auth: Auth }): Promise<Actor> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new ConvexError({ code: "UNAUTHENTICATED", message: "Sign in first." });
  const roles = identity.roles;
  return { id: identity.subject, roles: Array.isArray(roles) ? roles.map(String) : [] };
}
