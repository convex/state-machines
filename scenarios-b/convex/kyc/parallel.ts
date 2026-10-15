import { v } from "convex/values";
import { defineMachine } from "../machines";
import { LINK_MS, MAX_RESENDS, newToken } from "./kyc";

// Scenario 9 the other way, to compare with kyc.ts: suspension is a second
// machine on the same row (`members.access`), so suspending never moves
// onboarding and lifting is one step. What it costs instead: every step a
// user takes checks `access` itself (the `active` guard), as XState's
// parallel regions would with `in()`. Regions can react to each other here
// only through guards, and nothing checks that a new user step has one.
//
// Smaller than kyc.ts (no appeal), since it's only here to compare.

export const onboarding = defineMachine({
  id: "onboarding",
  name: "Onboarding, with suspension apart",
  description: "Email, then identity. Suspension is the access machine's.",
  table: "members",
  field: "onboarding",
  initial: "email_unverified",

  events: {
    VERIFY_EMAIL: { token: v.string() },
    RESEND: {},
    START_IDENTITY: {},
    IDENTITY_APPROVED: { inquiryId: v.string() },
    IDENTITY_DECLINED: { inquiryId: v.string(), reason: v.string() },
  },

  guards: {
    active: { description: "The account is suspended." },
    tokenMatches: { description: "That link isn't the latest one.", needsPayload: true },
    canResend: { description: `The link was already sent ${MAX_RESENDS + 1} times.` },
    fromProvider: { description: "Only the identity provider can report a result." },
    sameInquiry: { description: "That result is for another inquiry.", needsPayload: true },
  },

  effects: {
    sendLink: { returns: "email_unverified", description: "A new link, for 15 minutes." },
    expireLink: { returns: "link_expired", description: "The link stops working." },
    verifyEmail: { returns: "email_verified", description: "Notes when." },
    startIdentity: { returns: "identity_pending", description: "Opens an inquiry with the provider." },
    approve: { returns: "verified", description: "Notes when." },
    decline: { returns: "rejected", description: "Keeps the provider's reason." },
  },

  states: {
    email_unverified: {
      label: "Email not verified",
      // Runs on while suspended: a suspension doesn't stop the link expiring.
      after: { ms: LINK_MS, to: "link_expired", effect: "expireLink", label: "Link expires" },
      on: {
        VERIFY_EMAIL: { to: "email_verified", guard: ["active", "tokenMatches"], effect: "verifyEmail" },
        RESEND: { to: "email_unverified", guard: ["active", "canResend"], effect: "sendLink" },
      },
    },
    link_expired: {
      label: "Link expired",
      on: { RESEND: { to: "email_unverified", guard: ["active", "canResend"], effect: "sendLink" } },
    },
    email_verified: {
      label: "Email verified",
      on: { START_IDENTITY: { to: "identity_pending", guard: "active", effect: "startIdentity" } },
    },
    identity_pending: {
      label: "Identity check pending",
      on: {
        // No `active`: the provider's result lands while suspended, with no
        // extra rules and no second index.
        IDENTITY_APPROVED: { to: "verified", guard: ["fromProvider", "sameInquiry"], effect: "approve" },
        IDENTITY_DECLINED: { to: "rejected", guard: ["fromProvider", "sameInquiry"], effect: "decline" },
      },
    },
    verified: { label: "Verified", final: true },
    rejected: { label: "Rejected", final: true },
  },
}).implement({
  guards: {
    active: async (ctx, { id }) => (await ctx.db.get("members", id))!.access.status === "active",
    tokenMatches: (_ctx, { state, event }) => state.token === event.token,
    canResend: (_ctx, { state }) => state.resends < MAX_RESENDS,
    fromProvider: (_ctx, { actor }) => actor?.id === "provider",
    sameInquiry: (_ctx, { state, event }) => state.inquiryId === event.inquiryId,
  },
  effects: {
    sendLink: async (_ctx, { state }) => ({ token: newToken(), resends: state.resends + 1 }),
    expireLink: async (_ctx, { state }) => ({ resends: state.resends }),
    verifyEmail: async () => ({ verifiedAt: Date.now() }),
    startIdentity: async () => ({ inquiryId: `inq_${newToken()}` }),
    approve: async (_ctx, { state }) => ({ inquiryId: state.inquiryId, verifiedAt: Date.now() }),
    decline: async (_ctx, { state, event }) => ({ inquiryId: state.inquiryId, reason: event.reason, appealed: false }),
  },
});

export const access = defineMachine({
  id: "access",
  name: "Access",
  description: "Whether the member may act. An admin suspends and lifts it.",
  table: "members",
  field: "access",
  initial: "active",

  events: { SUSPEND: { reason: v.string() }, LIFT: {} },
  guards: { isAdmin: { description: "Only an admin can do that." } },
  effects: { suspend: { returns: "suspended", description: "Notes why and when." } },

  states: {
    active: {
      label: "Active",
      on: { SUSPEND: { to: "suspended", guard: "isAdmin", effect: "suspend", label: "Suspend" } },
    },
    // One way back, whatever onboarding is doing.
    suspended: { label: "Suspended", on: { LIFT: { to: "active", guard: "isAdmin", label: "Lift" } } },
  },
}).implement({
  guards: { isAdmin: (_ctx, { actor }) => actor?.roles?.includes("admin") ?? false },
  effects: { suspend: async (_ctx, { event }) => ({ reason: event.reason, suspendedAt: Date.now() }) },
});
