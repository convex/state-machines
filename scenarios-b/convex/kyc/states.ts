import { v, type Infer } from "convex/values";
import { machineTimer } from "../../../convex/lib/machine";

// A user's onboarding: email, then identity, then a decision. An admin can
// suspend it from any state, and lifting the suspension returns it to the
// state it was in (XState's history state). Here that's data: `suspended`
// keeps the state it interrupted, so these are declared once and used twice.

// Each state's own data, without a timer, so `suspended` can hold any of them.
const emailUnverified = v.object({
  status: v.literal("email_unverified"),
  // A real app keeps a hash and emails the token. Kept plain for the tests.
  token: v.string(),
  resends: v.number(),
});
const linkExpired = v.object({ status: v.literal("link_expired"), resends: v.number() });
const emailVerified = v.object({ status: v.literal("email_verified"), verifiedAt: v.number() });
// Waiting for the identity provider's webhook.
const identityPending = v.object({ status: v.literal("identity_pending"), inquiryId: v.string() });
const verified = v.object({ status: v.literal("verified"), inquiryId: v.string(), verifiedAt: v.number() });
const rejected = v.object({
  status: v.literal("rejected"),
  inquiryId: v.string(),
  reason: v.string(),
  // One appeal each. A rejection that came out of an appeal is final in practice.
  appealed: v.boolean(),
});
const appeal = v.object({
  status: v.literal("appeal"),
  inquiryId: v.string(),
  reason: v.string(),
  message: v.string(),
});

/** Any state a suspension can interrupt, as it was. Its timer isn't kept: lifting arms a fresh one. */
export const resumable = v.union(
  emailUnverified,
  linkExpired,
  emailVerified,
  identityPending,
  verified,
  rejected,
  appeal,
);
export type Resumable = Infer<typeof resumable>;

export const kycState = v.union(
  // The magic link works for 15 minutes.
  emailUnverified.extend({ timer: machineTimer }),
  linkExpired,
  emailVerified,
  identityPending,
  verified,
  rejected,
  appeal,
  // The history state, as data: the state it interrupted, to go back to.
  v.object({
    status: v.literal("suspended"),
    reason: v.string(),
    suspendedAt: v.number(),
    resume: resumable,
  }),
);

// The other way, for comparison (parallel.ts): suspension as a second
// machine on the row, so onboarding never moves. No `suspended` state and no
// `resume` here; each user step checks `access` instead.
export const onboardingState = v.union(
  emailUnverified.extend({ timer: machineTimer }),
  linkExpired,
  emailVerified,
  identityPending,
  verified,
  rejected,
);
export const accessState = v.union(
  v.object({ status: v.literal("active") }),
  v.object({ status: v.literal("suspended"), reason: v.string(), suspendedAt: v.number() }),
);
