import { v } from "convex/values";
import type { EffectFn } from "../../convex/lib/machine";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import type { booking } from "./booking/booking";
import type { delivery } from "./dispatch/delivery";
import type { MutationCtx } from "./functions";
import type { kyc } from "./kyc/kyc";
import { defineMachine } from "./machines";
import { choice } from "./workarounds";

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

declare const ctx: MutationCtx;
declare const bookingId: Id<"bookings">;
declare const matchId: Id<"matches">;
declare const playerId: Id<"players">;
declare const revisionId: Id<"revisions">;
declare const userId: Id<"users">;
declare const deliveryId: Id<"deliveries">;

// ---------------------------------------------------------------- Booking

// Only a waitlisted booking has a place in line, and only held and offered
// ones have a timer: no optional `joinedAt?` or `expiresAt?` on the row.
assert<Equal<Extract<Doc<"bookings">["state"], { joinedAt: number }>["status"], "waitlisted">>();
assert<Equal<Extract<Doc<"bookings">["state"], { timer: unknown }>["status"], "held" | "offered">>();
assert<Equal<(typeof booking)["~types"]["status"], Doc<"bookings">["state"]["status"]>>();

export async function bookingShortcuts() {
  // @ts-expect-error the waitlist follow-up offering a place by hand
  await ctx.db.patch("bookings", bookingId, { state: { status: "offered", offeredAt: 0 } });
  // @ts-expect-error bookings are created by booking.create(), which sets the state
  await ctx.db.insert("bookings", { slotId: "" as Id<"slots">, customer: "Mia", state: { status: "requested" }, stateRev: 0 });
  // The app's own fields are fine.
  await ctx.db.patch("bookings", bookingId, { customer: "Mia Lee" });
}

const bookingBase = {
  id: "bookingProbe",
  table: "bookings",
  field: "state",
  initial: "requested",
  events: { REQUEST: {}, PAY: { paymentId: v.string() } },
  guards: { placeFree: { description: "Full." } },
  effects: { confirm: { returns: "confirmed", description: "Pays." }, lapse: { returns: "expired", description: "Lapses." } },
} as const;
const bookingEnds = {
  offered: { after: { ms: 1, to: "expired", effect: "lapse" } },
  confirmed: {},
  checked_in: {},
  completed: {},
  no_show: {},
  cancelled: {},
  expired: {},
} as const;

defineMachine({
  ...bookingBase,
  states: {
    // @ts-expect-error waitlisted has data (joinedAt), so joining the line needs an effect that returns it
    requested: { on: { REQUEST: choice({ to: "held", guard: "placeFree" }, { to: "waitlisted" }) } },
    held: { after: { ms: 1, to: "expired", effect: "lapse" }, on: { PAY: { to: "confirmed", effect: "confirm" } } },
    waitlisted: {},
    ...bookingEnds,
  },
});

defineMachine({
  ...bookingBase,
  states: {
    requested: {
      on: {
        // @ts-expect-error the library's own list form: a list of transitions type-checks to `never`
        REQUEST: [{ to: "held", guard: "placeFree" }, { to: "held" }],
      },
    },
    held: { after: { ms: 1, to: "expired", effect: "lapse" }, on: { PAY: { to: "confirmed", effect: "confirm" } } },
    waitlisted: {},
    ...bookingEnds,
  },
});

defineMachine({
  ...bookingBase,
  states: {
    // A hole in the `choice` workaround: a misspelled option in one member
    // isn't an error (keyof a union is only the keys every member shares),
    // and the runtime check doesn't look for unknown keys either. `gaurd` is
    // dropped and the hold always wins.
    requested: { on: { REQUEST: choice({ to: "held", gaurd: "placeFree" }, { to: "held" }) } },
    // @ts-expect-error held's member has a timer, so it needs `after`
    held: { on: { PAY: { to: "confirmed", effect: "confirm" } } },
    waitlisted: {},
    ...bookingEnds,
  },
});

// @ts-expect-error confirmed's data needs what was paid, too
export const confirm: Effect<typeof booking, "confirm"> = async (_ctx, { event }) => ({ paymentId: event.paymentId });

// ---------------------------------------------------------- Lobby, match

export async function lobbyShortcuts() {
  // @ts-expect-error handing the host over by writing the phase
  await ctx.db.patch("matches", matchId, { phase: { status: "waiting", host: playerId } });
  // @ts-expect-error a player's seat belongs to the player machine
  await ctx.db.patch("players", playerId, { seat: { status: "ready" } });
  // @ts-expect-error so does the match's rev
  await ctx.db.patch("matches", matchId, { phaseRev: 0 });
}

// Nobody hosts a running match: `host` is only in the lobby's two states.
assert<Equal<Extract<Doc<"matches">["phase"], { host: unknown }>["status"], "waiting" | "countdown">>();

defineMachine({
  id: "matchProbe",
  table: "matches",
  field: "phase",
  initial: "empty",
  events: { JOIN: {}, START: {} },
  effects: { seat: { returns: "waiting", description: "Seats." }, go: { returns: "in_progress", description: "Go." } },
  groups: {
    // @ts-expect-error a group's transition needs a `to`: staying put means different data in each state
    lobby: { states: ["waiting", "countdown"], on: { START: { effect: "seat" } } },
  },
  states: {
    empty: { on: { JOIN: { to: "waiting", effect: "seat" } } },
    waiting: {},
    countdown: { after: { ms: 1, to: "in_progress", effect: "go" } },
    in_progress: {},
    finished: {},
    abandoned: {},
  },
});

// ------------------------------------------------------------- Publishing

export async function publishingShortcuts() {
  // @ts-expect-error rescheduling by writing the time leaves the old job armed
  await ctx.db.patch("revisions", revisionId, { state: { status: "scheduled", publishAt: 0, job: "" as Id<"_scheduled_functions"> } });
  // Content is app data: nothing stops an edit to a live revision.
  await ctx.db.patch("revisions", revisionId, { body: "Edited after publishing." });
}

defineMachine({
  id: "postProbe",
  table: "posts",
  field: "stage",
  initial: "draft",
  events: { EDIT: {} },
  receives: { REVISION_PUBLISHED: { from: "revision" } },
  effects: { goLive: { returns: "published", description: "Live." } },
  states: {
    draft: { on: { REVISION_PUBLISHED: { to: "published", effect: "goLive" } } },
    published: {
      on: {
        // @ts-expect-error the bug the first draft had: published has `live`, not `lastLive`
        REVISION_PUBLISHED: {
          to: "published",
          effect: "goLive",
          sends: { machine: "revision", event: "SUPERSEDED", to: "stage.lastLive" },
        },
      },
    },
    unpublished: {},
    archived: {},
  },
});

// ---------------------------------------------------------- Onboarding, KYC

export async function kycShortcuts(resume: Extract<Doc<"users">["kyc"], { status: "suspended" }>["resume"]) {
  // @ts-expect-error lifting a suspension by writing back what it remembered
  await ctx.db.patch("users", userId, { kyc: resume });
  // @ts-expect-error suspending without the machine
  await ctx.db.patch("users", userId, { kyc: { status: "suspended", reason: "x", suspendedAt: 0, resume } });
}

// @ts-expect-error each LIFT branch's effect returns its own state's data, and verified's needs verifiedAt
export const resumeVerified: Effect<typeof kyc, "resume_verified"> = async () => ({
  inquiryId: "inq",
  reason: "x",
  appealed: false,
});

// ------------------------------------------------------------- Dispatch

export async function dispatchShortcuts() {
  // The position next to the state is app data, so it's allowed...
  await ctx.db.patch("deliveries", deliveryId, { location: { lat: 0, lng: 0, at: 0 } });
  // @ts-expect-error ...and inside the state, it isn't
  await ctx.db.patch("deliveries", deliveryId, { dispatch: { status: "assigned", driver: "" as Id<"drivers"> } });
}

// @ts-expect-error a stay-put effect returns all of picked_up's data again
export const move: Effect<typeof delivery, "move"> = async (_ctx, { event }) => ({
  position: { lat: event.lat, lng: event.lng, at: 0 },
});
