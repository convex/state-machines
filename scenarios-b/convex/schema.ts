import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { bookingState } from "./booking/states";
import { dispatchState } from "./dispatch/states";
import { accessState, kycState, onboardingState } from "./kyc/states";
import { matchPhase, playerSeat } from "./lobby/states";
import { postStage, revisionState } from "./publishing/states";

// Scenarios 6 to 10, one app. Each machine's states are a union field on its
// table (each scenario's states.ts); everything else is plain app data.
export default defineSchema({
  // ------------------------------------------------------------ 6. Booking
  slots: defineTable({
    label: v.string(),
    startsAt: v.number(),
    capacity: v.number(),
    price: v.number(),
  }),
  bookings: defineTable({
    slotId: v.id("slots"),
    customer: v.string(),
    state: bookingState,
    stateRev: v.number(),
  })
    // Places taken are a count over this, per status. The line is the
    // waitlisted range, in joinedAt order (missing in every other state).
    .index("by_slot_status", ["slotId", "state.status", "state.joinedAt"]),

  // --------------------------------------------------- 7. Lobby and match
  matches: defineTable({
    name: v.string(),
    minPlayers: v.number(),
    maxPlayers: v.number(),
    phase: matchPhase,
    phaseRev: v.number(),
  }),
  players: defineTable({
    matchId: v.id("matches"),
    name: v.string(),
    seat: playerSeat,
  })
    // Join order is _creationTime, so the next host is the first row here.
    .index("by_match", ["matchId"])
    .index("by_match_seat", ["matchId", "seat.status"]),

  // ------------------------------------------------------- 8. Publishing
  posts: defineTable({
    title: v.string(),
    slug: v.string(),
    stage: postStage,
    stageRev: v.number(),
  }),
  revisions: defineTable({
    postId: v.id("posts"),
    number: v.number(),
    // The content is app data. Nothing stops an edit after publishing except
    // the endpoint (publishing/functions.ts): the machine doesn't own it.
    title: v.string(),
    body: v.string(),
    state: revisionState,
    stateRev: v.number(),
  })
    .index("by_post", ["postId", "number"])
    .index("by_post_status", ["postId", "state.status"]),

  // ------------------------------------------------- 9. Onboarding / KYC
  users: defineTable({
    email: v.string(),
    kyc: kycState,
    kycRev: v.number(),
  })
    .index("by_email", ["email"])
    // The identity provider's webhook names the inquiry, not the user. While
    // suspended, the inquiry is in the remembered state, so it needs its own.
    .index("by_inquiry", ["kyc.inquiryId"])
    .index("by_resumed_inquiry", ["kyc.resume.inquiryId"]),
  // The same, as two machines on one row (kyc/parallel.ts), to compare.
  members: defineTable({
    email: v.string(),
    onboarding: onboardingState,
    access: accessState,
  }).index("by_inquiry", ["onboarding.inquiryId"]),

  // -------------------------------------------------- 10. Delivery dispatch
  drivers: defineTable({
    name: v.string(),
    // App data: the effects that assign and release a driver set it.
    available: v.boolean(),
  }).index("by_available", ["available"]),
  deliveries: defineTable({
    order: v.string(),
    dispatch: dispatchState,
    dispatchRev: v.number(),
    // The driver's live position, written every few seconds, on the same row
    // as the state (as the scenario asks). See dispatch/functions.ts for what
    // that costs, and `driverLocations` for the recommended alternative.
    location: v.optional(v.object({ lat: v.number(), lng: v.number(), at: v.number() })),
  }).index("by_status_driver", ["dispatch.status", "dispatch.driver"]),
  // One row per delivery in transit, so pings never touch the delivery row.
  driverLocations: defineTable({
    deliveryId: v.id("deliveries"),
    lat: v.number(),
    lng: v.number(),
    at: v.number(),
  }).index("by_delivery", ["deliveryId"]),
});
