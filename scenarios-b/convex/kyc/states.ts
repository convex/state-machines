import { v, type Infer } from "convex/values";

// A user's onboarding: email, then identity, then a decision. An admin can
// suspend it from any state, and lifting the suspension returns it to the
// state it was in (XState's history state). Here that's data: `suspended`
// keeps the state it interrupted, so these are declared once and used twice.
// The link's 15 minutes are the machine's timer, in the library's
// machineTimers table, so a state is the same value wherever it's kept.

const emailUnverified = v.object({
  kind: v.literal("email_unverified"),
  // A real app keeps a hash and emails the token. Kept plain for the tests.
  token: v.string(),
  resends: v.number(),
  expiresAt: v.number(),
});
const linkExpired = v.object({ kind: v.literal("link_expired"), resends: v.number() });
const emailVerified = v.object({ kind: v.literal("email_verified"), verifiedAt: v.number() });
// Waiting for the identity provider's webhook.
const identityPending = v.object({ kind: v.literal("identity_pending"), inquiryId: v.string() });
const verified = v.object({ kind: v.literal("verified"), inquiryId: v.string(), verifiedAt: v.number() });
const rejected = v.object({
  kind: v.literal("rejected"),
  inquiryId: v.string(),
  reason: v.string(),
  // One appeal each. A rejection that came out of an appeal is final in practice.
  appealed: v.boolean(),
});
const appeal = v.object({
  kind: v.literal("appeal"),
  inquiryId: v.string(),
  reason: v.string(),
  message: v.string(),
});

/** Any state a suspension can interrupt, as it was. */
export const resumable = v.union(emailUnverified, linkExpired, emailVerified, identityPending, verified, rejected, appeal);
export type Resumable = Infer<typeof resumable>;

export const kycState = v.union(
  emailUnverified,
  linkExpired,
  emailVerified,
  identityPending,
  verified,
  rejected,
  appeal,
  // The history state, as data: the state it interrupted, to go back to.
  v.object({
    kind: v.literal("suspended"),
    reason: v.string(),
    suspendedAt: v.number(),
    resume: resumable,
  }),
);

// The other way, for comparison (parallel.ts): suspension as a second
// machine on the row, so onboarding never moves. No `suspended` state and no
// `resume` here; each user step checks `accessState` instead.
export const onboardingState = v.union(emailUnverified, linkExpired, emailVerified, identityPending, verified, rejected);
export const accessState = v.union(
  v.object({ kind: v.literal("active") }),
  v.object({ kind: v.literal("suspended"), reason: v.string(), suspendedAt: v.number() }),
);
