import type { Auth } from "convex/server";
import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import schema from "../schema";
import { isAdmin, LINK_MS, MAX_RESENDS, newToken } from "./kyc";

// Scenario 9 the other way, to compare with kyc.ts: suspension is a second
// machine on the same row (`members.accessState`), so suspending never moves
// onboarding and lifting is one step. What it costs instead: every step a
// user takes checks `accessState` itself (the `active` guard), as XState's
// parallel regions would with `in()`. Regions can react to each other here
// only through guards, and nothing checks that a new user step has one. A
// role can't do it: a role's check sees the row's fields, not its states.
//
// Both machines are born by the same event, SIGN_UP, as the catalog requires
// of machines that share a row. Smaller than kyc.ts (no appeal), since it's
// only here to compare.

// Both machines' `user` role: the identity is the member's.
const user = async (ctx: { auth: Auth }, { row }: { row: { subject: string } }) => (await ctx.auth.getUserIdentity())?.subject === row.subject;

export const onboarding = defineMachine(
  schema,
  {
    name: "onboarding",
    history: false,
    table: "members",
    field: "onboardingState",
    callers: { user: "Only the user themselves can do that." },
    events: {
      user: { SIGN_UP: {}, VERIFY_EMAIL: { token: v.string() }, RESEND: {}, START_IDENTITY: {} },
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
    labels: { SIGN_UP: "Sign up", LINK_EXPIRED: "Link expires" },
    states: {
      start: { on: { SIGN_UP: { to: "email_unverified", effect: "sendFirstLink" } } },
      email_unverified: {
        label: "Email not verified",
        // Runs on while suspended: a suspension doesn't stop the link expiring.
        timers: { LINK_EXPIRED: { at: "expiresAt" } },
        on: {
          VERIFY_EMAIL: { to: "email_verified", guard: ["active", "tokenMatches"], effect: "verifyEmail" },
          RESEND: { to: "email_unverified", guard: ["active", "canResend"], effect: "sendLink" },
          LINK_EXPIRED: { to: "link_expired", effect: "expireLink" },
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
    callers: { user },
    guards: {
      // The other machine's state is on the same row.
      active: (_ctx, { row }) => row.accessState.kind === "active",
      tokenMatches: (_ctx, { state, event }) => state.token === event.token,
      canResend: (_ctx, { state }) => state.resends < MAX_RESENDS,
      sameInquiry: (_ctx, { state, event }) => state.inquiryId === event.inquiryId,
    },
    effects: {
      sendFirstLink: async () => ({ kind: "email_unverified", token: newToken(), resends: 0, expiresAt: Date.now() + LINK_MS }),
      sendLink: async (_ctx, { state }) => ({ kind: "email_unverified", token: newToken(), resends: state.resends + 1, expiresAt: Date.now() + LINK_MS }),
      expireLink: async (_ctx, { state }) => ({ kind: "link_expired", resends: state.resends }),
      verifyEmail: async () => ({ kind: "email_verified", verifiedAt: Date.now() }),
      startIdentity: async () => ({ kind: "identity_pending", inquiryId: `inq_${newToken()}` }),
      approve: async (_ctx, { state }) => ({ kind: "verified", inquiryId: state.inquiryId, verifiedAt: Date.now() }),
      decline: async (_ctx, { state, event }) => ({ kind: "rejected", inquiryId: state.inquiryId, reason: event.reason, appealed: false }),
    },
  },
);

export const access = defineMachine(
  schema,
  {
    name: "access",
    history: false,
    table: "members",
    field: "accessState",
    callers: { user: "Only the user themselves can do that.", admin: "Only an admin can do that." },
    events: { user: { SIGN_UP: {} }, admin: { SUSPEND: { reason: v.string() }, LIFT: {} } },
    labels: { SIGN_UP: "Sign up", SUSPEND: "Suspend", LIFT: "Lift" },
    states: {
      start: { on: { SIGN_UP: { to: "active" } } },
      active: { label: "Active", on: { SUSPEND: { to: "suspended", effect: "suspend" } } },
      // One way back, whatever onboarding is doing.
      suspended: { label: "Suspended", on: { LIFT: { to: "active" } } },
    },
  },
  {
    callers: { user, admin: (ctx) => isAdmin(ctx) },
    effects: { suspend: async (_ctx, { event }) => ({ kind: "suspended", reason: event.reason, suspendedAt: Date.now() }) },
  },
);
