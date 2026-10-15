import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation } from "../functions";
import type { MutationCtx } from "../machines";
import { kyc, newToken } from "./kyc";

// Onboarding's endpoints. Who's asking is the caller's identity: the admin
// guards read its role, so no argument can make a caller an admin (v2's
// `admin: true` argument stood in for that).

export const signUp = mutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) =>
    await kyc.create(ctx, { email, state: { kind: "email_unverified", token: newToken(), resends: 0 } }),
});

// Every event a user or an admin can send: the machine's public events. The
// provider's results aren't among them.
export const send = mutation({
  args: { userId: v.id("users"), event: kyc.publicEvents },
  handler: async (ctx, { userId, event }) => await kyc.send(ctx, userId, event),
});

// The identity provider's webhook, after an HTTP action checked its
// signature. Its event ID is the request ID, so a redelivery is a duplicate.
export const identityResult = internalMutation({
  args: {
    eventId: v.string(),
    inquiryId: v.string(),
    outcome: v.union(v.literal("approved"), v.literal("declined")),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { eventId, inquiryId, outcome, reason }) => {
    const user = await byInquiry(ctx, inquiryId);
    if (!user) throw new ConvexError({ code: "UNKNOWN_INQUIRY", message: `No user has inquiry ${inquiryId}.` });
    const event =
      outcome === "approved"
        ? ({ type: "IDENTITY_APPROVED", inquiryId } as const)
        : ({ type: "IDENTITY_DECLINED", inquiryId, reason: reason ?? "Not given." } as const);
    return await kyc.send(ctx, user._id, event, { requestId: eventId });
  },
});

// A suspended user's inquiry is in `state.resume`, not `state`, so it takes
// a second index: the remembered state is hidden from the live one's.
async function byInquiry(ctx: MutationCtx, inquiryId: string) {
  return (
    (await ctx.db
      .query("users")
      .withIndex("by_inquiry", (q) => q.eq("state.inquiryId", inquiryId))
      .unique()) ??
    (await ctx.db
      .query("users")
      .withIndex("by_resumed_inquiry", (q) => q.eq("state.resume.inquiryId", inquiryId))
      .unique())
  );
}

// For the caller: the admin guards read the query's identity.
export const nextSteps = query({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => await kyc.inspect(ctx, userId),
});
