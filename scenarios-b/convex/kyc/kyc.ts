import type { Auth } from "convex/server";
import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import schema from "../schema";
import type { Resumable } from "./states";

// Scenario 9. A user verifies their email with a magic link (15 minutes,
// resendable), then their identity with an outside provider, whose webhook
// says verified or rejected; a rejection can be appealed once.
//
// The provider's results are server events: only `sendServer` sends them,
// and the lint rule keeps that inside internalMutations, so a user can't
// approve themselves. The user's events need the `user` role and an admin's
// the `admin` role, checked before any guard: v3's `isAdmin` guard sat on 12
// transitions, and anyone could send a user's events.
//
// An admin can suspend from any state, and lifting returns to the state it
// interrupted: XState's history state. The library has no history states,
// and a transition has one fixed target, so this is still a pattern:
//
//   - `suspended` keeps the state it interrupted, as `resume` (states.ts).
//     SUSPEND is written on each of the seven states (v4 has no groups), and
//     its effect copies the state.
//   - LIFT is one guarded branch per state it can go back to, each with a
//     `was_*` guard to pick it: a guard isn't told which branch it guards.
//     One effect serves all seven, and the library checks it returned the
//     branch's state.
//   - The provider's webhook can arrive while suspended. `suspended` takes it
//     and updates `resume`, or the result would be lost.
//
// parallel.ts is the other way, to compare: suspension as a second machine
// on the row, so the onboarding state never moves.

export const LINK_MS = 15 * 60_000;
export const MAX_RESENDS = 3;

type ResumableKind = Resumable["kind"];
// Back to where it was.
const lift = <K extends ResumableKind>(kind: K) => ({ to: kind, guard: `was_${kind}`, effect: "resume", label: "Lift" }) as const;
const suspend = { SUSPEND: { to: "suspended", effect: "suspend", label: "Suspend" } } as const;

export const kyc = defineMachine(
  schema,
  {
    name: "kyc",
    table: "users",
    callers: {
      user: "Only the user themselves can do that.",
      admin: "Only an admin can do that.",
    },
    events: {
      user: { SIGN_UP: {}, VERIFY_EMAIL: { token: v.string() }, RESEND: {}, START_IDENTITY: {}, APPEAL: { message: v.string() } },
      admin: { SUSPEND: { reason: v.string() }, LIFT: {}, UPHOLD_APPEAL: {}, DENY_APPEAL: {} },
      // The identity provider's webhook (kyc/functions.ts).
      server: {
        IDENTITY_APPROVED: { inquiryId: v.string() },
        IDENTITY_DECLINED: { inquiryId: v.string(), reason: v.string() },
      },
    },
    guards: {
      tokenMatches: "That link isn't the latest one.",
      canResend: `The link was already sent ${MAX_RESENDS + 1} times.`,
      sameInquiry: "That result is for another inquiry.",
      canAppeal: "This decision was already appealed.",
      // One per state LIFT can go back to: a guard can't see which branch it guards.
      was_email_unverified: "It wasn't waiting for an email link.",
      was_link_expired: "Its link hadn't expired.",
      was_email_verified: "It wasn't at email verified.",
      was_identity_pending: "It wasn't waiting for the identity check.",
      was_verified: "It wasn't verified.",
      was_rejected: "It wasn't rejected.",
      was_appeal: "It wasn't under appeal.",
      resumesPending: "It wasn't waiting for that identity check.",
    },
    states: {
      start: { on: { SIGN_UP: { to: "email_unverified", effect: "sendFirstLink", label: "Sign up" } } },
      email_unverified: {
        label: "Email not verified",
        timers: { LINK_EXPIRED: { at: "expiresAt" } },
        on: {
          VERIFY_EMAIL: { to: "email_verified", guard: "tokenMatches", effect: "verifyEmail", label: "Click the link" },
          // A fresh deadline moves the timer: v4 does not re-enter the same kind.
          RESEND: { to: "email_unverified", guard: "canResend", effect: "sendLink", label: "Resend" },
          LINK_EXPIRED: { to: "link_expired", effect: "expireLink", label: "Link expires" },
          ...suspend,
        },
      },
      link_expired: {
        label: "Link expired",
        on: { RESEND: { to: "email_unverified", guard: "canResend", effect: "sendLink", label: "Resend" }, ...suspend },
      },
      email_verified: {
        label: "Email verified",
        on: { START_IDENTITY: { to: "identity_pending", effect: "startIdentity", label: "Check identity" }, ...suspend },
      },
      identity_pending: {
        label: "Identity check pending",
        on: {
          IDENTITY_APPROVED: { to: "verified", guard: "sameInquiry", effect: "approve", label: "Approved" },
          IDENTITY_DECLINED: { to: "rejected", guard: "sameInquiry", effect: "decline", label: "Declined" },
          ...suspend,
        },
      },
      verified: { label: "Verified", on: { ...suspend } },
      rejected: {
        label: "Rejected",
        on: { APPEAL: { to: "appeal", guard: "canAppeal", effect: "appeal", label: "Appeal" }, ...suspend },
      },
      appeal: {
        label: "Appeal",
        on: {
          UPHOLD_APPEAL: { to: "verified", effect: "upholdAppeal", label: "Uphold" },
          DENY_APPEAL: { to: "rejected", effect: "denyAppeal", label: "Deny" },
          ...suspend,
        },
      },
      suspended: {
        label: "Suspended",
        on: {
          LIFT: [
            lift("email_unverified"),
            lift("link_expired"),
            lift("email_verified"),
            lift("identity_pending"),
            lift("verified"),
            lift("rejected"),
            lift("appeal"),
          ],
          // Stays suspended; the state it goes back to moves on.
          IDENTITY_APPROVED: { guard: "resumesPending", effect: "resultMeanwhile", label: "Approved meanwhile" },
          IDENTITY_DECLINED: { guard: "resumesPending", effect: "resultMeanwhile", label: "Declined meanwhile" },
        },
      },
    },
  },
  {
    callers: {
      user: async (ctx, row) => (await ctx.auth.getUserIdentity())?.subject === row.subject,
      admin: (ctx) => isAdmin(ctx),
    },
    guards: {
      tokenMatches: (_ctx, { state, event }) => state.token === event.token,
      canResend: (_ctx, { state }) => state.resends < MAX_RESENDS,
      sameInquiry: (_ctx, { state, event }) => state.inquiryId === event.inquiryId,
      canAppeal: (_ctx, { state }) => !state.appealed,
      was_email_unverified: was("email_unverified"),
      was_link_expired: was("link_expired"),
      was_email_verified: was("email_verified"),
      was_identity_pending: was("identity_pending"),
      was_verified: was("verified"),
      was_rejected: was("rejected"),
      was_appeal: was("appeal"),
      resumesPending: (_ctx, { state, event }) => state.resume.kind === "identity_pending" && state.resume.inquiryId === event.inquiryId,
    },
    // Each returns the whole state it enters, or the one it stays in.
    effects: {
      sendFirstLink: async () => ({ kind: "email_unverified", token: newToken(), resends: 0, expiresAt: Date.now() + LINK_MS }),
      sendLink: async (_ctx, { state }) => ({ kind: "email_unverified", token: newToken(), resends: state.resends + 1, expiresAt: Date.now() + LINK_MS }),
      expireLink: async (_ctx, { state }) => ({ kind: "link_expired", resends: state.resends }),
      verifyEmail: async () => ({ kind: "email_verified", verifiedAt: Date.now() }),
      // A real app schedules an action here that opens the inquiry with the
      // provider under this reference (a mutation can't call out), and the
      // webhook comes back with it.
      startIdentity: async () => ({ kind: "identity_pending", inquiryId: `inq_${newToken()}` }),
      approve: async (_ctx, { state }) => ({ kind: "verified", inquiryId: state.inquiryId, verifiedAt: Date.now() }),
      decline: async (_ctx, { state, event }) => ({ kind: "rejected", inquiryId: state.inquiryId, reason: event.reason, appealed: false }),
      appeal: async (_ctx, { state, event }) => ({ kind: "appeal", inquiryId: state.inquiryId, reason: state.reason, message: event.message }),
      upholdAppeal: async (_ctx, { state }) => ({ kind: "verified", inquiryId: state.inquiryId, verifiedAt: Date.now() }),
      denyAppeal: async (_ctx, { state }) => ({ kind: "rejected", inquiryId: state.inquiryId, reason: state.reason, appealed: true }),
      // The state it leaves, as it is: no timer in it to drop.
      suspend: async (_ctx, { state, event }) => ({ kind: "suspended", reason: event.reason, suspendedAt: Date.now(), resume: state }),
      // Every LIFT branch: the remembered state is the next one. The types
      // allow any of the seven here; the library refuses a `kind` that isn't
      // the branch's (WRONG_STATE), which v3's relabelling couldn't.
      resume: async (_ctx, { state }) =>
        state.resume.kind === "email_unverified" ? { ...state.resume, expiresAt: Date.now() + LINK_MS } : state.resume,
      // What identity_pending's own transitions would have done, again.
      resultMeanwhile: async (_ctx, { state, event }) => ({
        ...state,
        resume:
          event.type === "IDENTITY_APPROVED"
            ? { kind: "verified" as const, inquiryId: event.inquiryId, verifiedAt: Date.now() }
            : { kind: "rejected" as const, inquiryId: event.inquiryId, reason: event.reason, appealed: false },
      }),
    },
  },
);

export function newToken() {
  return crypto.randomUUID().replaceAll("-", "");
}

/** Who's asking is the caller's identity: an admin's has the admin role. */
export async function isAdmin(ctx: { auth: Auth }) {
  return (await ctx.auth.getUserIdentity())?.role === "admin";
}

function was(kind: ResumableKind) {
  return (_ctx: unknown, { state }: { state: { resume: Resumable } }) => state.resume.kind === kind;
}
