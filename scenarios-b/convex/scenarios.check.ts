import { v } from "convex/values";
import type { EffectFn, ServerMark } from "../../convex/lib/machine";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { booking } from "./booking/booking";
import { delivery } from "./dispatch/delivery";
import { kyc } from "./kyc/kyc";
import { match } from "./lobby/match";
import { player } from "./lobby/player";
import { defineMachine, type MutationCtx } from "./machines";
import type { post } from "./publishing/post";
import { revision } from "./publishing/revision";

// Compile-time probes for the five scenarios: `tsc --noEmit -p convex`
// type-checks this file and nothing runs it (two dots in the name, so Convex
// doesn't deploy it). Each @ts-expect-error must really be an error, or tsc
// fails. Most are the shortcut a coding agent would take.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;
// The code behind a machine's named effect, checked against its rules.
type Effect<M extends { "~types": { rules: unknown } }, Name extends string> = EffectFn<
  DataModel,
  M["~types"]["rules"],
  Name
>;

declare const ctx: MutationCtx; // the app's public mutation (functions.ts)
declare const serverCtx: MutationCtx & ServerMark; // its internalMutation
declare const bookingId: Id<"bookings">;
declare const matchId: Id<"matches">;
declare const playerId: Id<"players">;
declare const revisionId: Id<"revisions">;
declare const userId: Id<"users">;
declare const deliveryId: Id<"deliveries">;

// ---------------------------------------------------------------- Booking

// Only a waitlisted booking has a place in line, and no state has a timer:
// the machineStore component keeps them.
assert<Equal<Extract<Doc<"bookings">["state"], { joinedAt: number }>["kind"], "waitlisted">>();
assert<Equal<Extract<Doc<"bookings">["state"], { timer: unknown }>, never>>();
// What a public endpoint can take: not PAY (the server's) or OFFER (a booking's).
assert<
  Equal<(typeof booking)["publicEvents"]["type"]["type"], "REQUEST" | "CANCEL" | "CHECK_IN" | "COMPLETE" | "NO_SHOW">
>();

export async function bookingShortcuts(slotId: Id<"slots">) {
  // @ts-expect-error the waitlist offering a place by hand
  await ctx.db.patch("bookings", bookingId, { state: { kind: "offered", offeredAt: 0 } });
  // @ts-expect-error bookings are created by booking.create(), which checks the start state
  await ctx.db.insert("bookings", { slotId, customer: "Mia", state: { kind: "requested" } });
  // @ts-expect-error a booking starts requested: one created held would skip the capacity guard
  await booking.create(ctx, { slotId, customer: "Mia", state: { kind: "held" } });
  // @ts-expect-error PAY is a server event: a public mutation can't confirm a place
  await booking.send(ctx, bookingId, { type: "PAY", paymentId: "made_up" });
  await booking.send(serverCtx, bookingId, { type: "PAY", paymentId: "pay_1" });
  // @ts-expect-error OFFER comes only from a booking's link, not even the server
  await booking.send(serverCtx, bookingId, { type: "OFFER" });
  // @ts-expect-error nor the timer's event
  await booking.send(serverCtx, bookingId, { type: "HOLD_LAPSED" });
  // The app's own fields are fine.
  await ctx.db.patch("bookings", bookingId, { customer: "Mia Lee" });
}

const bookingBase = {
  name: "bookingProbe",
  table: "bookings",
  initial: "requested",
  events: { public: { REQUEST: {} } },
  guards: { placeFree: "Full." },
} as const;
const bookingEnds = {
  held: {},
  waitlisted: {},
  offered: {},
  confirmed: {},
  checked_in: {},
  completed: {},
  no_show: {},
  cancelled: {},
  expired: {},
} as const;

// v2's list form type-checked to never, so it had `choice()`. Lists work,
// and each item is checked on its own.
defineMachine(
  {
    ...bookingBase,
    states: {
      requested: {
        on: {
          REQUEST: [
            { to: "held", guard: "placeFree" },
            // @ts-expect-error waitlisted has data (joinedAt), so joining the line needs an effect that returns it
            { to: "waitlisted" },
          ],
        },
      },
      ...bookingEnds,
    },
  },
  { guards: { placeFree: () => true } },
);

defineMachine(
  {
    ...bookingBase,
    states: {
      requested: {
        on: {
          REQUEST: [
            // @ts-expect-error a misspelled option in one item: `choice()` let this through, and the guard vanished
            { to: "held", gaurd: "placeFree" },
            { to: "held" },
          ],
        },
      },
      ...bookingEnds,
    },
  },
  { guards: { placeFree: () => true } },
);

// @ts-expect-error confirmed's data needs what was paid, too
export const confirm: Effect<typeof booking, "confirm"> = async (_ctx, { event }) => ({ paymentId: event.paymentId });

// ---------------------------------------------------------- Lobby, match

export async function lobbyShortcuts() {
  // @ts-expect-error handing the host over by writing the state
  await ctx.db.patch("matches", matchId, { state: { kind: "waiting", host: playerId } });
  // @ts-expect-error a player's state belongs to the player machine
  await ctx.db.patch("players", playerId, { state: { kind: "ready" } });
  // @ts-expect-error WON comes only from the match's link
  await player.send(serverCtx, playerId, { type: "WON" });
}

// Nobody hosts a running match: `host` is only in the lobby's two states.
assert<Equal<Extract<Doc<"matches">["state"], { host: unknown }>["kind"], "waiting" | "countdown">>();

// A link is typed by what the receiver declares from this sender.
type LeaveArgs = Parameters<(typeof player)["implementation"]["effects"]["leave"]>[1];
declare const toMatch: LeaveArgs["send"];
toMatch(match, matchId, { type: "PLAYER_LEFT", player: playerId });
// @ts-expect-error PLAYER_LEFT says who left
toMatch(match, matchId, { type: "PLAYER_LEFT" });
// @ts-expect-error a player's ID isn't a match's
toMatch(match, playerId, { type: "PLAYER_LEFT", player: playerId });
// @ts-expect-error the match doesn't take JOIN from a player's link
toMatch(match, matchId, { type: "JOIN", name: "Mia" });

// Staying put takes a partial update, or nothing (v2 wanted the whole member).
export const seatPlayer: Effect<typeof match, "seatPlayer"> = async () => {};
// The one that should fail and doesn't: passHost both stays in `waiting` and
// moves countdown to `waiting`, so its return type is a partial or the whole
// member, and `{}` passes. From countdown it writes a `waiting` with no host,
// which only the schema refuses, at runtime.
export const passHostTooLittle: Effect<typeof match, "passHost"> = async () => ({});

// ------------------------------------------------------------- Publishing

export async function publishingShortcuts() {
  // @ts-expect-error rescheduling by writing the time would skip moving the timer
  await ctx.db.patch("revisions", revisionId, { state: { kind: "scheduled", publishAt: 0 } });
  // Content is app data: nothing stops an edit to a live revision.
  await ctx.db.patch("revisions", revisionId, { body: "Edited after publishing." });
  // @ts-expect-error the scheduled publish is the timer's event: no caller sends it
  await revision.send(serverCtx, revisionId, { type: "PUBLISH_DUE" });
}

// The bug v2's first draft had (a send via `stage.lastLive` from a state
// that only has `live`), now in the effect's own code, and still caught.
export const goLive: Effect<typeof post, "goLive"> = async (_ctx, { state, event, send }) => {
  // @ts-expect-error published has `live`, not `lastLive`
  if (state.kind === "published") send(revision, state.lastLive, { type: "SUPERSEDED" });
  return { live: event.revision, publishedAt: 0 };
};

// ---------------------------------------------------------- Onboarding, KYC

export async function kycShortcuts(resume: Extract<Doc<"users">["state"], { kind: "suspended" }>["resume"]) {
  // @ts-expect-error lifting a suspension by writing back what it remembered
  await ctx.db.patch("users", userId, { state: resume });
  // @ts-expect-error v2's worst finding: a user approving themselves. The provider's result is a server event
  await kyc.send(ctx, userId, { type: "IDENTITY_APPROVED", inquiryId: "inq_1" });
  await kyc.send(serverCtx, userId, { type: "IDENTITY_APPROVED", inquiryId: "inq_1" });
}
// The public endpoint's validator can't carry it either.
assert<Equal<Extract<(typeof kyc)["publicEvents"]["type"], { type: "IDENTITY_APPROVED" }>, never>>();

// The other one that should fail and doesn't: one effect serves all seven
// LIFT branches, so its return type is any of their data. This returns
// rejected's for every branch; the effect's runtime check is what's left.
export const resumeAnything: Effect<typeof kyc, "resume"> = async () => ({ inquiryId: "inq", reason: "x", appealed: false });

// ------------------------------------------------------------- Dispatch

export async function dispatchShortcuts() {
  // @ts-expect-error assigning a driver by writing the state
  await ctx.db.patch("deliveries", deliveryId, { state: { kind: "assigned", driver: "" as Id<"drivers"> } });
  // @ts-expect-error the position isn't the delivery's: it has a table of its own
  await ctx.db.patch("deliveries", deliveryId, { location: { lat: 0, lng: 0, at: 0 } });
  // @ts-expect-error DRIVER_FREE comes only from another delivery's link
  await delivery.send(serverCtx, deliveryId, { type: "DRIVER_FREE" });
}
void v;
