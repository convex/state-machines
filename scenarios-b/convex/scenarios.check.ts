import { defineMachine, type EffectFn } from "../../convex/lib/machine";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { booking } from "./booking/booking";
import { delivery } from "./dispatch/delivery";
import type { MutationCtx } from "./functions";
import { kyc } from "./kyc/kyc";
import { match } from "./lobby/match";
import { player } from "./lobby/player";
import type { post } from "./publishing/post";
import { revision } from "./publishing/revision";
import schema from "./schema";

// Compile-time probes, never deployed (two dots in the filename). Every
// directive must fail or tsc fails. The remaining two type gaps below
// deliberately compile, and have runtime checks in the scenario tests.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;
type Effect<M extends { "~types": { rules: unknown } }, N extends string> = EffectFn<DataModel, M["~types"]["rules"], N>;
declare const ctx: MutationCtx;
declare const bookingId: Id<"bookings">;
declare const matchId: Id<"matches">;
declare const playerId: Id<"players">;
declare const revisionId: Id<"revisions">;
declare const userId: Id<"users">;
declare const deliveryId: Id<"deliveries">;

assert<Equal<Extract<Doc<"bookings">["state"], { joinedAt: number }>["kind"], "waitlisted">>();
assert<Equal<Extract<Doc<"bookings">["state"], { timer: unknown }>, never>>();
assert<Equal<(typeof booking)["events"]["customer"]["type"]["type"], "REQUEST" | "CANCEL">>();
assert<Equal<Extract<Doc<"matches">["state"], { host: unknown }>["kind"], "waiting" | "countdown">>();
assert<Equal<Extract<(typeof kyc)["events"]["user"]["type"], { type: "IDENTITY_APPROVED" }>, never>>();

export async function bookingShortcuts(slotId: Id<"slots">) {
  // @ts-expect-error offering a place by writing the state
  await ctx.db.patch("bookings", bookingId, { state: { kind: "offered", offeredAt: 0 } });
  // @ts-expect-error a machine owns inserts too
  await ctx.db.insert("bookings", { slotId, customer: "Mia", state: { kind: "held" } });
  // @ts-expect-error a birth takes an event, not an initial state
  await booking.create(ctx, { slotId, customer: "Mia", state: { kind: "held" } }, { type: "REQUEST" });
  // @ts-expect-error every birth needs its start event
  await booking.create(ctx, { slotId, customer: "Mia" });
  // @ts-expect-error PAY is the provider's, not a role's
  await booking.send(ctx, bookingId, { type: "PAY", paymentId: "fake" });
  await booking.sendServer(ctx, bookingId, { type: "PAY", paymentId: "pay_1" });
  // @ts-expect-error a server can't impersonate a booking's link
  await booking.sendServer(ctx, bookingId, { type: "OFFER" });
  // @ts-expect-error nor a timer
  await booking.sendServer(ctx, bookingId, { type: "HOLD_LAPSED" });
  // @ts-expect-error request receipts were removed
  await booking.send(ctx, bookingId, { type: "CANCEL" }, { requestId: "retry" });
  // @ts-expect-error use remove(), which cancels timers and records deletion
  await ctx.db.delete("bookings", bookingId);
  // @ts-expect-error the library alone writes its bookkeeping
  await ctx.db.patch("machineTimers", "" as Id<"machineTimers">, { dueAt: 0 });
  await ctx.db.patch("bookings", bookingId, { customer: "Mia Lee" });
}

const bookingBase = {
  name: "bookingProbe", table: "bookings", callers: { customer: "Customer only." },
  events: { customer: { REQUEST: {} } }, guards: { placeFree: "Full." },
} as const;
const bookingEnds = { held: {}, waitlisted: {}, offered: {}, confirmed: {}, checked_in: {}, completed: {}, no_show: {}, cancelled: {}, expired: {} } as const;

defineMachine(schema, {
  ...bookingBase,
  states: {
    start: { on: { REQUEST: [
      { to: "held", guard: "placeFree" },
      // @ts-expect-error waitlisted has data, so entering it needs an effect
      { to: "waitlisted" },
    ] } },
    ...bookingEnds,
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true } });

defineMachine(schema, {
  ...bookingBase,
  states: {
    start: { on: { REQUEST: [
      // @ts-expect-error each option in a guarded list is checked
      { to: "held", gaurd: "placeFree" },
      { to: "held" },
    ] } },
    ...bookingEnds,
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true } });

// @ts-expect-error confirmed needs paid as well as paymentId
export const confirm: Effect<typeof booking, "confirm"> = async (_ctx, { event }) => ({ kind: "confirmed", paymentId: event.paymentId });

export async function lobbyShortcuts() {
  // @ts-expect-error handing the host over by writing the state
  await ctx.db.patch("matches", matchId, { state: { kind: "waiting", host: playerId } });
  // @ts-expect-error a player's state belongs to its machine
  await ctx.db.patch("players", playerId, { state: { kind: "ready" } });
  // @ts-expect-error WON comes only from the match's link
  await player.sendServer(ctx, playerId, { type: "WON" });
  // @ts-expect-error no endpoint can bypass JOIN's capacity guard by creating a player
  await player.createServer(ctx, { matchId, name: "Gatecrasher" }, { type: "SEAT" });
}
// v3 accepted both; v4 requires a whole state even for stay/move effects.
// @ts-expect-error staying put returns the state, not nothing
export const seatPlayer: Effect<typeof match, "seatPlayer"> = async () => {};
// @ts-expect-error passHost always needs waiting's host, including from countdown
export const passHostTooLittle: Effect<typeof match, "passHost"> = async () => ({});
// @ts-expect-error effects must include the right discriminant
export const wrongHostKind: Effect<typeof match, "passHost"> = async () => ({ kind: "countdown", host: playerId });

export async function publishingShortcuts() {
  // @ts-expect-error writing a deadline would skip moving the timer
  await ctx.db.patch("revisions", revisionId, { state: { kind: "scheduled", publishAt: 0 } });
  // App data can still be edited after publication: the endpoint enforces this.
  await ctx.db.patch("revisions", revisionId, { body: "Edited after publishing." });
  // @ts-expect-error no caller can send a timer's event
  await revision.sendServer(ctx, revisionId, { type: "PUBLISH_DUE" });
}
export const goLive: Effect<typeof post, "goLive"> = async (_ctx, { state, event }) => {
  // @ts-expect-error published has live, not lastLive
  if (state.kind === "published") void state.lastLive;
  return { kind: "published", live: event.revision, publishedAt: 0 };
};

export async function kycShortcuts(resume: Extract<Doc<"users">["state"], { kind: "suspended" }>["resume"]) {
  // @ts-expect-error lifting by writing state skips the machine
  await ctx.db.patch("users", userId, { state: resume });
  // @ts-expect-error a user can't approve themselves through send
  await kyc.send(ctx, userId, { type: "IDENTITY_APPROVED", inquiryId: "inq_1" });
  // This compiles on any mutation ctx. Internal endpoint visibility plus the
  // sendServer lint rule, not a capability type, protects the boundary now.
  await kyc.sendServer(ctx, userId, { type: "IDENTITY_APPROVED", inquiryId: "inq_1" });
}
// Still compiles: a shared effect's return is the union of its targets. v4
// catches the wrong branch's kind at runtime instead of relabelling it.
export const resumeAnything: Effect<typeof kyc, "resume"> = async () => ({ kind: "rejected", inquiryId: "inq", reason: "x", appealed: false });
// New gap: declared links' to/payload aren't typed by the receiver. Both
// compile, and INVALID_EVENT or LINK_REFUSED catches the mistake at runtime.
export const wrongTarget: (typeof player)["implementation"]["links"]["match.PLAYER_LEFT"] = {
  to: () => playerId,
  payload: () => ({ player: matchId }),
};

export async function dispatchShortcuts() {
  // @ts-expect-error assigning a driver by writing state
  await ctx.db.patch("deliveries", deliveryId, { state: { kind: "assigned", driver: "" as Id<"drivers"> } });
  // @ts-expect-error position has its own table
  await ctx.db.patch("deliveries", deliveryId, { location: { lat: 0, lng: 0, at: 0 } });
  // @ts-expect-error DRIVER_FREE comes only from a delivery's link
  await delivery.sendServer(ctx, deliveryId, { type: "DRIVER_FREE" });
  // @ts-expect-error offering isn't a driver's event
  await delivery.send(ctx, deliveryId, { type: "OFFER" });
}
