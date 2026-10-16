import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { machineTables } from "../../convex/lib/machine";
import { bookingState } from "./booking/states";
import { deliveryState } from "./dispatch/states";
import { accessState, kycState, onboardingState } from "./kyc/states";
import { matchState, playerState } from "./lobby/states";
import { postState, revisionState } from "./publishing/states";

// Scenarios 6 to 10, one app. Each machine's states are a union tagged with
// `kind`, on its table's `state` field (each scenario's states.ts), or on
// `<name>State` when a row holds two machines. Nothing else about a machine
// is on the row: its timers and history are the library's two tables, spread
// in first. Everything else is plain app data.
export default defineSchema({
  ...machineTables,

  // ------------------------------------------------------------ 6. Booking
  slots: defineTable({
    label: v.string(),
    startsAt: v.number(),
    capacity: v.number(),
    price: v.number(),
  }),
  bookings: defineTable({
    slotId: v.id("slots"),
    // The identity's subject: the `customer` role checks it.
    customer: v.string(),
    state: bookingState,
  })
    // Places taken are a count over this, per state. The line is the
    // waitlisted range, in joinedAt order (missing in every other state).
    .index("by_slot_state", ["slotId", "state.kind", "state.joinedAt"]),

  // --------------------------------------------------- 7. Lobby and match
  matches: defineTable({
    name: v.string(),
    minPlayers: v.number(),
    maxPlayers: v.number(),
    state: matchState,
  }),
  players: defineTable({
    matchId: v.id("matches"),
    name: v.string(),
    state: playerState,
  })
    // Join order is _creationTime, so the next host is the first row here.
    .index("by_match", ["matchId"])
    .index("by_match_state", ["matchId", "state.kind"]),

  // ------------------------------------------------------- 8. Publishing
  posts: defineTable({
    title: v.string(),
    slug: v.string(),
    state: postState,
  }),
  revisions: defineTable({
    postId: v.id("posts"),
    number: v.number(),
    // The content is app data. Nothing stops an edit after publishing except
    // the endpoint (publishing/functions.ts): the machine doesn't own it.
    title: v.string(),
    body: v.string(),
    state: revisionState,
  })
    .index("by_post", ["postId", "number"])
    .index("by_post_state", ["postId", "state.kind"]),

  // ------------------------------------------------- 9. Onboarding / KYC
  users: defineTable({
    email: v.string(),
    // The identity's subject. A role's check sees the row's own fields, not
    // its _id (it runs at birth too, before there is one), so "this user"
    // needs the subject stored here.
    subject: v.string(),
    state: kycState,
  })
    .index("by_email", ["email"])
    // The identity provider's webhook names the inquiry, not the user. While
    // suspended, the inquiry is in the remembered state, so it needs its own.
    .index("by_inquiry", ["state.inquiryId"])
    .index("by_resumed_inquiry", ["state.resume.inquiryId"]),
  // The same, as two machines on one row (kyc/parallel.ts), to compare.
  members: defineTable({
    email: v.string(),
    subject: v.string(),
    onboardingState,
    accessState,
  }).index("by_inquiry", ["onboardingState.inquiryId"]),
  // The provider's webhook deliveries seen, by its own event ID, so a
  // redelivery runs once. v3 kept request receipts; v4 leaves this to the app.
  identityEvents: defineTable({ eventId: v.string() }).index("by_eventId", ["eventId"]),

  // -------------------------------------------------- 10. Delivery dispatch
  drivers: defineTable({
    name: v.string(),
    // App data: the effects that assign and release a driver set it.
    available: v.boolean(),
  }).index("by_available", ["available"]),
  deliveries: defineTable({
    order: v.string(),
    state: deliveryState,
  }).index("by_state_driver", ["state.kind", "state.driver"]),
  // The driver's live position, one row per delivery on the road, so a ping
  // every few seconds never touches the delivery row the machine and its
  // readers read.
  driverLocations: defineTable({
    deliveryId: v.id("deliveries"),
    lat: v.number(),
    lng: v.number(),
    at: v.number(),
  }).index("by_delivery", ["deliveryId"]),
});
