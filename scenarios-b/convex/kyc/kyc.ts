import type { Auth } from "convex/server";
import { v } from "convex/values";
import { defineMachine } from "../machines";
import type { Resumable } from "./states";

// Scenario 9. A user verifies their email with a magic link (15 minutes,
// resendable), then their identity with an outside provider, whose webhook
// says verified or rejected; a rejection can be appealed once.
//
// The provider's results are server events: only an internalMutation can
// send them, so a user can't approve themselves, by construction. v2 needed
// an actor guard someone had to remember, and its first version forgot it.
//
// An admin can suspend from any state, and lifting returns to the state it
// interrupted: XState's history state. The library has no history states,
// and a transition has one fixed target, so this is still a pattern:
//
//   - `suspended` keeps the state it interrupted, as `resume` (states.ts).
//     SUSPEND is one group transition, and its effect copies the state.
//   - LIFT is one guarded branch per state it can go back to, each with a
//     `was_*` guard to pick it. One effect serves all seven: it's told which
//     branch it's in (`to`), and returns that state.
//   - The provider's webhook can arrive while suspended. `suspended` takes it
//     and updates `resume`, or the result would be lost.
//
// parallel.ts is the other way, to compare: suspension as a second machine
// on the row, so the onboarding state never moves.

export const LINK_MS = 15 * 60_000;
export const MAX_RESENDS = 3;

type ResumableKind = Resumable["kind"];
// Back to where it was.
const lift = <K extends ResumableKind>(kind: K) =>
  ({ to: kind, guard: ["isAdmin", `was_${kind}`], effect: "resume", label: "Lift" }) as const;

export const kyc = defineMachine(
  {
    name: "kyc",
    table: "users",
    initial: "email_unverified",
    events: {
      public: {
        VERIFY_EMAIL: { token: v.string() },
        RESEND: {},
        START_IDENTITY: {},
        APPEAL: { message: v.string() },
        // Admins: public callers whose identity has the admin role (isAdmin).
        SUSPEND: { reason: v.string() },
        LIFT: {},
        UPHOLD_APPEAL: {},
        DENY_APPEAL: {},
      },
      // The identity provider's webhook (kyc/functions.ts), with its event ID
      // as the request ID, so a redelivery is a duplicate.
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
      isAdmin: "Only an admin can do that.",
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
    groups: {
      active: {
        label: "Not suspended",
        states: ["email_unverified", "link_expired", "email_verified", "identity_pending", "verified", "rejected", "appeal"],
        on: { SUSPEND: { to: "suspended", guard: "isAdmin", effect: "suspend", label: "Suspend" } },
      },
    },
    states: {
      email_unverified: {
        label: "Email not verified",
        timers: { LINK_EXPIRED: { after: LINK_MS } },
        on: {
          VERIFY_EMAIL: { to: "email_verified", guard: "tokenMatches", effect: "verifyEmail", label: "Click the link" },
          // Back in, so the old link's timer goes and a new one starts.
          RESEND: { to: "email_unverified", guard: "canResend", effect: "sendLink", label: "Resend" },
          LINK_EXPIRED: { to: "link_expired", effect: "expireLink", label: "Link expires" },
        },
      },
      link_expired: {
        label: "Link expired",
        on: { RESEND: { to: "email_unverified", guard: "canResend", effect: "sendLink", label: "Resend" } },
      },
      email_verified: {
        label: "Email verified",
        on: { START_IDENTITY: { to: "identity_pending", effect: "startIdentity", label: "Check identity" } },
      },
      identity_pending: {
        label: "Identity check pending",
        on: {
          IDENTITY_APPROVED: { to: "verified", guard: "sameInquiry", effect: "approve", label: "Approved" },
          IDENTITY_DECLINED: { to: "rejected", guard: "sameInquiry", effect: "decline", label: "Declined" },
        },
      },
      verified: { label: "Verified" },
      rejected: {
        label: "Rejected",
        on: { APPEAL: { to: "appeal", guard: "canAppeal", effect: "appeal", label: "Appeal" } },
      },
      appeal: {
        label: "Appeal",
        on: {
          UPHOLD_APPEAL: { to: "verified", guard: "isAdmin", effect: "upholdAppeal", label: "Uphold" },
          DENY_APPEAL: { to: "rejected", guard: "isAdmin", effect: "denyAppeal", label: "Deny" },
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
    guards: {
      tokenMatches: (_ctx, { state, event }) => state.token === event.token,
      canResend: (_ctx, { state }) => state.resends < MAX_RESENDS,
      sameInquiry: (_ctx, { state, event }) => state.inquiryId === event.inquiryId,
      canAppeal: (_ctx, { state }) => !state.appealed,
      isAdmin: (ctx) => isAdmin(ctx),
      was_email_unverified: was("email_unverified"),
      was_link_expired: was("link_expired"),
      was_email_verified: was("email_verified"),
      was_identity_pending: was("identity_pending"),
      was_verified: was("verified"),
      was_rejected: was("rejected"),
      was_appeal: was("appeal"),
      resumesPending: (_ctx, { state, event }) =>
        state.resume.kind === "identity_pending" && state.resume.inquiryId === event.inquiryId,
    },
    effects: {
      sendLink: async (_ctx, { state }) => ({ token: newToken(), resends: state.resends + 1 }),
      expireLink: async (_ctx, { state }) => ({ resends: state.resends }),
      verifyEmail: async () => ({ verifiedAt: Date.now() }),
      // A real app schedules an action here that opens the inquiry with the
      // provider under this reference (a mutation can't call out), and the
      // webhook comes back with it.
      startIdentity: async () => ({ inquiryId: `inq_${newToken()}` }),
      approve: async (_ctx, { state }) => ({ inquiryId: state.inquiryId, verifiedAt: Date.now() }),
      decline: async (_ctx, { state, event }) => ({ inquiryId: state.inquiryId, reason: event.reason, appealed: false }),
      appeal: async (_ctx, { state, event }) => ({ inquiryId: state.inquiryId, reason: state.reason, message: event.message }),
      upholdAppeal: async (_ctx, { state }) => ({ inquiryId: state.inquiryId, verifiedAt: Date.now() }),
      denyAppeal: async (_ctx, { state }) => ({ inquiryId: state.inquiryId, reason: state.reason, appealed: true }),
      // The group's effect sees all seven states, and keeps the one it's
      // leaving as it is: no timer in it to drop.
      suspend: async (_ctx, { state, event }) => ({ reason: event.reason, suspendedAt: Date.now(), resume: state }),
      // Every LIFT branch. The guard picked it, and `to` says which; the
      // library owns `kind`, so the remembered state is the next one's data.
      // The types allow any of the seven states' data here, so it checks.
      resume: async (_ctx, { state, to }) => {
        if (state.resume.kind !== to) throw new Error(`Suspended from ${state.resume.kind}, so it can't go back to ${to}.`);
        return state.resume;
      },
      // What identity_pending's own transitions would have done, again.
      // Staying put: only `resume` changes.
      resultMeanwhile: async (_ctx, { event }) => ({
        resume:
          event.type === "IDENTITY_APPROVED"
            ? { kind: "verified" as const, inquiryId: event.inquiryId, verifiedAt: Date.now() }
            : { kind: "rejected" as const, inquiryId: event.inquiryId, reason: event.reason, appealed: false },
      }),
    },
    history: { payload: (event) => (event.type === "SUSPEND" ? { reason: event.reason } : undefined) },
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
