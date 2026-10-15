import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation, type MutationCtx } from "../functions";
import { kyc, newToken } from "./kyc";

// Onboarding's endpoints. `admin` stands in for auth: a real app reads the
// user's roles from their identity, never from the arguments.

export const signUp = mutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => await kyc.create(ctx, { email }, { token: newToken(), resends: 0 }),
});

export const send = mutation({
  args: {
    userId: v.id("users"),
    event: kyc.eventValidator,
    admin: v.optional(v.boolean()),
  },
  handler: async (ctx, { userId, event, admin }) =>
    await kyc.send(ctx, userId, event, {
      actor: admin ? { id: "admin", roles: ["admin"] } : { id: userId },
    }),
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
    return await kyc.send(ctx, user._id, event, { requestId: eventId, actor: { id: "provider" } });
  },
});

// A suspended user's inquiry is in `kyc.resume`, not `kyc`, so it takes a
// second index: the remembered state is hidden from the live one's.
async function byInquiry(ctx: MutationCtx, inquiryId: string) {
  return (
    (await ctx.db
      .query("users")
      .withIndex("by_inquiry", (q) => q.eq("kyc.inquiryId", inquiryId))
      .unique()) ??
    (await ctx.db
      .query("users")
      .withIndex("by_resumed_inquiry", (q) => q.eq("kyc.resume.inquiryId", inquiryId))
      .unique())
  );
}

export const nextSteps = query({
  args: { userId: v.id("users"), admin: v.optional(v.boolean()) },
  handler: async (ctx, { userId, admin }) =>
    await kyc.inspect(ctx, userId, { actor: admin ? { id: "admin", roles: ["admin"] } : { id: userId } }),
});
