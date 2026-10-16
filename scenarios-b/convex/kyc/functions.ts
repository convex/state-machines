import { ConvexError, v } from "convex/values";
import { query } from "../_generated/server";
import { internalMutation, mutation, type MutationCtx } from "../functions";
import { kyc } from "./kyc";

// Onboarding's endpoints. Who's asking is the caller's identity: the `user`
// role checks its subject against the row's, and the `admin` role its role,
// so no argument can make a caller either.

// A user is born by SIGN_UP, with the identity's subject.
export const signUp = mutation({
  args: { email: v.string(), event: v.optional(kyc.startEvents.user) },
  handler: async (ctx, { email, event }) => {
    const subject = (await ctx.auth.getUserIdentity())?.subject ?? "";
    return await kyc.create(ctx, { email, subject }, event ?? { type: "SIGN_UP" });
  },
});

// Every event a user or an admin can send. The provider's results aren't among them.
export const send = mutation({
  args: { userId: v.id("users"), event: v.union(kyc.events.user, kyc.events.admin) },
  handler: async (ctx, { userId, event }) => await kyc.send(ctx, userId, event),
});

// The identity provider's webhook, after an HTTP action checked its
// signature. The provider retries, so its event ID is kept, and a redelivery
// stops here: v4 has no request receipts.
export const identityResult = internalMutation({
  args: {
    eventId: v.string(),
    inquiryId: v.string(),
    outcome: v.union(v.literal("approved"), v.literal("declined")),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { eventId, inquiryId, outcome, reason }) => {
    if (await ctx.db.query("identityEvents").withIndex("by_eventId", (q) => q.eq("eventId", eventId)).unique()) return { status: "duplicate" as const };
    await ctx.db.insert("identityEvents", { eventId });
    const user = await byInquiry(ctx, inquiryId);
    if (!user) throw new ConvexError({ code: "UNKNOWN_INQUIRY", message: `No user has inquiry ${inquiryId}.` });
    const event =
      outcome === "approved"
        ? ({ type: "IDENTITY_APPROVED", inquiryId } as const)
        : ({ type: "IDENTITY_DECLINED", inquiryId, reason: reason ?? "Not given." } as const);
    return await kyc.send(ctx, user._id, event);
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

// For the caller: each role sees its own events.
export const nextSteps = query({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => await kyc.inspect(ctx, userId),
});
