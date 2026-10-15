import { v } from "convex/values";
import { defineMachine } from "../machines";
import { isAdmin, LINK_MS, MAX_RESENDS, newToken } from "./kyc";

// Scenario 9 the other way, to compare with kyc.ts: suspension is a second
// machine on the same row (`members.accessState`), so suspending never moves
// onboarding and lifting is one step. What it costs instead: every step a
// user takes checks `accessState` itself (the `active` guard), as XState's
// parallel regions would with `in()`. Regions can react to each other here
// only through guards, and nothing checks that a new user step has one.
//
// Smaller than kyc.ts (no appeal), since it's only here to compare.

export const onboarding = defineMachine(
  {
    name: "onboarding",
    table: "members",
    field: "onboardingState",
    initial: "email_unverified",
    events: {
      public: { VERIFY_EMAIL: { token: v.string() }, RESEND: {}, START_IDENTITY: {} },
      server: {
        IDENTITY_APPROVED: { inquiryId: v.string() },
        IDENTITY_DECLINED: { inquiryId: v.string(), reason: v.string() },
      },
    },
    guards: {
      active: "The account is suspended.",
      tokenMatches: "That link isn't the latest one.",
      canResend: `The link was already sent ${MAX_RESENDS + 1} times.`,
      sameInquiry: "That result is for another inquiry.",
    },
    states: {
      email_unverified: {
        label: "Email not verified",
        // Runs on while suspended: a suspension doesn't stop the link expiring.
        timers: { LINK_EXPIRED: { after: LINK_MS } },
        on: {
          VERIFY_EMAIL: { to: "email_verified", guard: ["active", "tokenMatches"], effect: "verifyEmail" },
          RESEND: { to: "email_unverified", guard: ["active", "canResend"], effect: "sendLink" },
          LINK_EXPIRED: { to: "link_expired", effect: "expireLink", label: "Link expires" },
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
          IDENTITY_APPROVED: { to: "verified", guard: "sameInquiry", effect: "approve" },
          IDENTITY_DECLINED: { to: "rejected", guard: "sameInquiry", effect: "decline" },
        },
      },
      verified: { label: "Verified" },
      rejected: { label: "Rejected" },
    },
  },
  {
    guards: {
      // The other machine's state is on the same row.
      active: (_ctx, { row }) => row.accessState.kind === "active",
      tokenMatches: (_ctx, { state, event }) => state.token === event.token,
      canResend: (_ctx, { state }) => state.resends < MAX_RESENDS,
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
  },
);

export const access = defineMachine(
  {
    name: "access",
    table: "members",
    field: "accessState",
    initial: "active",
    events: { public: { SUSPEND: { reason: v.string() }, LIFT: {} } },
    guards: { isAdmin: "Only an admin can do that." },
    states: {
      active: {
        label: "Active",
        on: { SUSPEND: { to: "suspended", guard: "isAdmin", effect: "suspend", label: "Suspend" } },
      },
      // One way back, whatever onboarding is doing.
      suspended: { label: "Suspended", on: { LIFT: { to: "active", guard: "isAdmin", label: "Lift" } } },
    },
  },
  {
    guards: { isAdmin: (ctx) => isAdmin(ctx) },
    effects: { suspend: async (_ctx, { event }) => ({ reason: event.reason, suspendedAt: Date.now() }) },
  },
);
