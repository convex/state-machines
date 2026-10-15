import { v } from "convex/values";
import type { MachineTimer } from "../../../convex/lib/machine";
import { defineMachine } from "../machines";
import { choice } from "../workarounds";
import type { Resumable } from "./states";

// Scenario 9. A user verifies their email with a magic link (15 minutes,
// resendable), then their identity with an outside provider, whose webhook
// says verified or rejected; a rejection can be appealed once.
//
// An admin can suspend from any state, and lifting returns to the state it
// interrupted: XState's history state. The library has no history states,
// and a transition has one fixed target, so this is a pattern:
//
//   - `suspended` keeps the state it interrupted, with its data, as `resume`
//     (states.ts). SUSPEND is one group transition, and its effect copies
//     the state it's leaving.
//   - LIFT is one guarded branch per state it can go back to, each with an
//     effect that returns that state's data out of `resume`. Seven of each.
//   - The provider's webhook can arrive while suspended. `suspended` takes it
//     and updates `resume`, or the result would be lost: a history state
//     doesn't hold on to events for the state it remembers.
//
// parallel.ts is the other way, to compare: suspension as a second machine
// on the row, so the onboarding state never moves.

export const LINK_MS = 15 * 60_000;
export const MAX_RESENDS = 3;

const isAdmin = "isAdmin";
// Back to where it was. Each branch's effect returns that state's data.
const lift = <S extends Resumable["status"]>(status: S) =>
  ({ to: status, guard: [isAdmin, `was_${status}`], effect: `resume_${status}`, label: "Lift" }) as const;

export const kyc = defineMachine({
  id: "kyc",
  name: "Onboarding and KYC",
  description: "Email, then identity, then a decision. Admins can suspend it from anywhere.",
  table: "users",
  field: "kyc",
  rev: "kycRev",
  initial: "email_unverified",

  events: {
    VERIFY_EMAIL: { token: v.string() },
    RESEND: {},
    START_IDENTITY: {},
    APPEAL: { message: v.string() },
    // The identity provider's webhook (kyc/functions.ts), with its event ID
    // as the request ID, so a redelivery is a duplicate.
    IDENTITY_APPROVED: { inquiryId: v.string() },
    IDENTITY_DECLINED: { inquiryId: v.string(), reason: v.string() },
    // Admins.
    SUSPEND: { reason: v.string() },
    LIFT: {},
    UPHOLD_APPEAL: {},
    DENY_APPEAL: {},
  },

  guards: {
    tokenMatches: { description: "That link isn't the latest one.", needsPayload: true },
    canResend: { description: `The link was already sent ${MAX_RESENDS + 1} times.` },
    // The webhook's events are caller events, so the public `send` endpoint
    // takes them too: without this, users could approve themselves.
    fromProvider: { description: "Only the identity provider can report a result." },
    sameInquiry: { description: "That result is for another inquiry.", needsPayload: true },
    canAppeal: { description: "This decision was already appealed." },
    isAdmin: { description: "Only an admin can do that." },
    // One per state LIFT can go back to, and an effect each below. `lift()`
    // builds the branches, but the declarations are written out.
    was_email_unverified: { description: "It wasn't waiting for an email link." },
    was_link_expired: { description: "Its link hadn't expired." },
    was_email_verified: { description: "It wasn't at email verified." },
    was_identity_pending: { description: "It wasn't waiting for the identity check." },
    was_verified: { description: "It wasn't verified." },
    was_rejected: { description: "It wasn't rejected." },
    was_appeal: { description: "It wasn't under appeal." },
    resumesPending: { description: "It wasn't waiting for that identity check.", needsPayload: true },
  },

  effects: {
    sendLink: { returns: "email_unverified", description: "A new link, for 15 minutes." },
    expireLink: { returns: "link_expired", description: "The link stops working." },
    verifyEmail: { returns: "email_verified", description: "Notes when." },
    startIdentity: { returns: "identity_pending", description: "Opens an inquiry with the provider." },
    approve: { returns: "verified", description: "Notes when." },
    decline: { returns: "rejected", description: "Keeps the provider's reason." },
    appeal: { returns: "appeal", description: "Keeps the user's message." },
    upholdAppeal: { returns: "verified", description: "Notes when." },
    denyAppeal: { returns: "rejected", description: "No more appeals." },
    suspend: { returns: "suspended", description: "Keeps the state it interrupts, to go back to." },
    resume_email_unverified: { returns: "email_unverified", description: "Restores it (a fresh 15 minutes)." },
    resume_link_expired: { returns: "link_expired", description: "Restores it." },
    resume_email_verified: { returns: "email_verified", description: "Restores it." },
    resume_identity_pending: { returns: "identity_pending", description: "Restores it." },
    resume_verified: { returns: "verified", description: "Restores it." },
    resume_rejected: { returns: "rejected", description: "Restores it." },
    resume_appeal: { returns: "appeal", description: "Restores it." },
    approveWhileSuspended: { returns: "suspended", description: "Lifting will go to verified." },
    declineWhileSuspended: { returns: "suspended", description: "Lifting will go to rejected." },
  },

  groups: {
    active: {
      label: "Not suspended",
      states: [
        "email_unverified",
        "link_expired",
        "email_verified",
        "identity_pending",
        "verified",
        "rejected",
        "appeal",
      ],
      on: { SUSPEND: { to: "suspended", guard: isAdmin, effect: "suspend", label: "Suspend" } },
    },
  },

  states: {
    email_unverified: {
      label: "Email not verified",
      after: { ms: LINK_MS, to: "link_expired", effect: "expireLink", label: "Link expires" },
      on: {
        VERIFY_EMAIL: { to: "email_verified", guard: "tokenMatches", effect: "verifyEmail", label: "Click the link" },
        // Back in, so the old link's timer goes and a new one starts.
        RESEND: { to: "email_unverified", guard: "canResend", effect: "sendLink", label: "Resend" },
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
        IDENTITY_APPROVED: {
          to: "verified",
          guard: ["fromProvider", "sameInquiry"],
          effect: "approve",
          label: "Approved",
        },
        IDENTITY_DECLINED: {
          to: "rejected",
          guard: ["fromProvider", "sameInquiry"],
          effect: "decline",
          label: "Declined",
        },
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
        UPHOLD_APPEAL: { to: "verified", guard: isAdmin, effect: "upholdAppeal", label: "Uphold" },
        DENY_APPEAL: { to: "rejected", guard: isAdmin, effect: "denyAppeal", label: "Deny" },
      },
    },
    suspended: {
      label: "Suspended",
      on: {
        LIFT: choice(
          lift("email_unverified"),
          lift("link_expired"),
          lift("email_verified"),
          lift("identity_pending"),
          lift("verified"),
          lift("rejected"),
          lift("appeal"),
        ),
        // Stays suspended; the state it goes back to moves on.
        IDENTITY_APPROVED: {
          guard: ["fromProvider", "resumesPending"],
          effect: "approveWhileSuspended",
          label: "Approved meanwhile",
        },
        IDENTITY_DECLINED: {
          guard: ["fromProvider", "resumesPending"],
          effect: "declineWhileSuspended",
          label: "Declined meanwhile",
        },
      },
    },
  },
}).implement({
  guards: {
    tokenMatches: (_ctx, { state, event }) => state.token === event.token,
    canResend: (_ctx, { state }) => state.resends < MAX_RESENDS,
    fromProvider: (_ctx, { actor }) => actor?.id === "provider",
    sameInquiry: (_ctx, { state, event }) => state.inquiryId === event.inquiryId,
    canAppeal: (_ctx, { state }) => !state.appealed,
    isAdmin: (_ctx, { actor }) => actor?.roles?.includes("admin") ?? false,
    was_email_unverified: was("email_unverified"),
    was_link_expired: was("link_expired"),
    was_email_verified: was("email_verified"),
    was_identity_pending: was("identity_pending"),
    was_verified: was("verified"),
    was_rejected: was("rejected"),
    was_appeal: was("appeal"),
    resumesPending: (_ctx, { state, event }) =>
      state.resume.status === "identity_pending" && state.resume.inquiryId === event.inquiryId,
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
    appeal: async (_ctx, { state, event }) => ({
      inquiryId: state.inquiryId,
      reason: state.reason,
      message: event.message,
    }),
    upholdAppeal: async (_ctx, { state }) => ({ inquiryId: state.inquiryId, verifiedAt: Date.now() }),
    denyAppeal: async (_ctx, { state }) => ({ inquiryId: state.inquiryId, reason: state.reason, appealed: true }),
    // The group's effect sees all seven states. The copy drops the link's
    // timer, which leaving the state cancels anyway.
    suspend: async (_ctx, { state, event }) => ({
      reason: event.reason,
      suspendedAt: Date.now(),
      resume: withoutTimer(state),
    }),
    resume_email_unverified: resumeAs("email_unverified"),
    resume_link_expired: resumeAs("link_expired"),
    resume_email_verified: resumeAs("email_verified"),
    resume_identity_pending: resumeAs("identity_pending"),
    resume_verified: resumeAs("verified"),
    resume_rejected: resumeAs("rejected"),
    resume_appeal: resumeAs("appeal"),
    // What identity_pending's own transitions would have done, again.
    approveWhileSuspended: async (_ctx, { state, event }) => ({
      reason: state.reason,
      suspendedAt: state.suspendedAt,
      resume: { status: "verified" as const, inquiryId: event.inquiryId, verifiedAt: Date.now() },
    }),
    declineWhileSuspended: async (_ctx, { state, event }) => ({
      reason: state.reason,
      suspendedAt: state.suspendedAt,
      resume: { status: "rejected" as const, inquiryId: event.inquiryId, reason: event.reason, appealed: false },
    }),
  },
  history: { record: (event) => (event.type === "SUSPEND" ? { reason: event.reason } : undefined) },
});

export function newToken() {
  return crypto.randomUUID().replaceAll("-", "");
}

type Suspended = { resume: Resumable };
type DataOf<S extends Resumable["status"]> = Omit<Extract<Resumable, { status: S }>, "status">;

function was(status: Resumable["status"]) {
  return (_ctx: unknown, { state }: { state: Suspended }) => state.resume.status === status;
}

// The guard chose the branch, but the types can't carry that into the
// effect, so it checks again.
function resumeAs<S extends Resumable["status"]>(status: S) {
  return async (_ctx: unknown, { state }: { state: Suspended }): Promise<DataOf<S>> => {
    if (state.resume.status !== status)
      throw new Error(`Suspended from ${state.resume.status}, so it can't go back to ${status}.`);
    const { status: _status, ...data } = state.resume;
    return data as unknown as DataOf<S>;
  };
}

// A cast: rest-spreading a union loses it. The schema still validates
// `resume` on write, so a snapshot that kept the timer would be refused.
function withoutTimer(state: Resumable | (Resumable & { timer: MachineTimer })): Resumable {
  const { timer: _timer, ...rest } = state as Resumable & { timer?: MachineTimer };
  return rest as Resumable;
}
