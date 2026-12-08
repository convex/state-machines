import type { Code } from "../capture.setup";
import type { Infer } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { defineMachine, defineMachines, type InternalCtx } from "@convex-dev/state-machines";
import type { Doc, Id } from "./_generated/dataModel";
import { booking } from "./booking/booking";
import { delivery } from "./dispatch/delivery";
import type { MutationCtx } from "./functions";
import { kyc } from "./kyc/kyc";
import { machines } from "./machines";
import { match } from "./lobby/match";
import { player } from "./lobby/player";
import { post } from "./publishing/post";
import { revision } from "./publishing/revision";
import schema from "./schema";

// Compile-time probes, never deployed (two dots in the filename). Every
// directive must fail or tsc fails. Two type gaps below deliberately
// compile, and have runtime checks in the scenario tests.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;
type Scenario = typeof booking | typeof match | typeof player | typeof post | typeof revision | typeof kyc;
type Effect<M extends Scenario, N extends string> = Code<M> extends { effects: infer E } ? E[N & keyof E] : never;
declare const ctx: MutationCtx;
declare const internalCtx: MutationCtx & InternalCtx;
declare const bookingId: Id<"bookings">;
declare const matchId: Id<"matches">;
declare const playerId: Id<"players">;
declare const revisionId: Id<"revisions">;
declare const userId: Id<"users">;
declare const deliveryId: Id<"deliveries">;

assert<Equal<Extract<Doc<"bookings">["state"], { joinedAt: number }>["kind"], "waitlisted">>();
assert<Equal<Extract<Doc<"bookings">["state"], { timer: unknown }>, never>>();
assert<Equal<(typeof booking)["events"]["customer"]["type"]["type"], "CANCEL">>();
assert<Equal<Extract<Doc<"matches">["state"], { host: unknown }>["kind"], "waiting" | "countdown">>();
assert<Equal<Extract<(typeof kyc)["events"]["user"]["type"], { type: "IDENTITY_APPROVED" }>, never>>();

export async function bookingShortcuts(slotId: Id<"slots">) {
  // @ts-expect-error offering a place by writing the state
  await ctx.db.patch("bookings", bookingId, { state: { kind: "offered", offeredAt: 0 } });
  // @ts-expect-error a machine owns inserts too
  await ctx.db.insert("bookings", { slotId, customer: "Mia", state: { kind: "held" }, stateTimers: [] });
  // @ts-expect-error a birth takes an event, not an initial state
  await booking.create(ctx, { slotId, customer: "Mia", state: { kind: "held" } }, { type: "REQUEST" });
  // @ts-expect-error every birth needs its start event
  await booking.create(ctx, { slotId, customer: "Mia" });
  // @ts-expect-error PAY is the provider's, not a role's
  await booking.send(ctx, bookingId, { type: "PAY", paymentId: "fake" });
  await booking.send(internalCtx, bookingId, { type: "PAY", paymentId: "pay_1" });
  // @ts-expect-error a server can't impersonate a booking's link
  await booking.send(ctx, bookingId, { type: "OFFER" });
  // @ts-expect-error nor a timer
  await booking.send(ctx, bookingId, { type: "HOLD_LAPSED" });
  // @ts-expect-error send takes no request receipt
  await booking.send(ctx, bookingId, { type: "CANCEL" }, { requestId: "retry" });
  // @ts-expect-error use internal purge(), which cancels timers and records deletion
  await ctx.db.delete("bookings", bookingId);
  // @ts-expect-error a booking's timers belong to the booking machine, like its state
  await ctx.db.patch("bookings", bookingId, { stateTimers: [] });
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
  await player.send(ctx, playerId, { type: "WON" });
  // @ts-expect-error no endpoint can bypass JOIN's capacity guard by creating a player
  await player.create(ctx, { matchId, name: "Gatecrasher" }, { type: "SEAT" });
}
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
  await revision.send(ctx, revisionId, { type: "PUBLISH_DUE" });
}
export const goLive: Effect<typeof post, "goLive"> = async (ctx, { state, from }) => {
  // @ts-expect-error published has live, not lastLive
  if (state.kind === "published") void state.lastLive;
  return { kind: "published", live: (await ctx.db.get("revisions", ctx.db.normalizeId("revisions", from.id)!))!._id, publishedAt: 0 };
};

export async function kycShortcuts(resume: Extract<Doc<"users">["state"], { kind: "suspended" }>["resume"]) {
  // @ts-expect-error lifting by writing state skips the machine
  await ctx.db.patch("users", userId, { state: resume });
  // @ts-expect-error a user can't approve themselves through send
  await kyc.send(ctx, userId, { type: "IDENTITY_APPROVED", inquiryId: "inq_1" });
  const { send } = kyc;
  // @ts-expect-error destructuring send cannot bypass the internal capability
  await send(ctx, userId, { type: "IDENTITY_APPROVED", inquiryId: "inq_1" });
}
// Compiles: a shared effect's return is the union of its targets. The
// library catches the wrong branch's kind at runtime (WRONG_STATE).
export const resumeAnything: Effect<typeof kyc, "resume"> = async () => ({ kind: "rejected", inquiryId: "inq", reason: "x", appealed: false });
// IDs are typed, but not by receiver: a player's ID compiles here, and the
// library throws LINK_TARGET at runtime.
export const wrongTarget: Code<typeof player>["links"]["match.PLAYER_LEFT"] = () => playerId;

export async function dispatchShortcuts() {
  // @ts-expect-error assigning a driver by writing state
  await ctx.db.patch("deliveries", deliveryId, { state: { kind: "assigned", driver: "" as Id<"drivers"> } });
  // @ts-expect-error position has its own table
  await ctx.db.patch("deliveries", deliveryId, { location: { lat: 0, lng: 0, at: 0 } });
  // @ts-expect-error DRIVER_FREE comes only from a delivery's link
  await delivery.send(ctx, deliveryId, { type: "DRIVER_FREE" });
  // @ts-expect-error offering isn't a driver's event
  await delivery.send(ctx, deliveryId, { type: "OFFER" });
}

export async function birthAndPurge() {
  // @ts-expect-error REQUEST is a birth event, not a row event
  await booking.send(ctx, bookingId, { type: "REQUEST" });
  // @ts-expect-error purge requires the internal brand
  await booking.purge(ctx, bookingId);
  await booking.purge(internalCtx, bookingId);
}
// @ts-expect-error another state's fields cannot leak through a spread
export const leakedDeadline: Effect<typeof revision, "publish"> = async () => ({ ...{ publishAt: 0 }, kind: "published", publishedAt: 0 });

defineMachine(schema, {
  ...bookingBase,
  states: {
    start: { on: { REQUEST: { to: "held" } } },
    ...bookingEnds,
    held: { on: {
      // @ts-expect-error every link must choose a refusal policy
      REQUEST: { sends: [{ machine: "booking", event: "OFFER" }] },
    } },
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true }, links: { "booking.OFFER": () => [] } });

defineMachine(schema, {
  ...bookingBase,
  states: {
    start: { on: { REQUEST: { to: "held" } } },
    ...bookingEnds,
    held: { timers: { EXPIRE: { after: 1 } }, on: {
      // @ts-expect-error a timer cannot roll back on receiver refusal
      EXPIRE: { sends: [{ machine: "booking", event: "OFFER", onRefused: "rollback" }] },
    } },
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true }, links: { "booking.OFFER": () => [] } });

defineMachine(schema, {
  ...bookingBase,
  states: {
    start: { on: {
      // @ts-expect-error a start cannot create children even with a declared birth event
      REQUEST: { to: "held", creates: { machine: "player", event: "SEAT" } },
    } },
    ...bookingEnds,
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true } });

// The public result validators keep typed child IDs.
assert<Equal<Infer<typeof match.results.send>, Awaited<ReturnType<typeof match.send>>>>();
assert<Equal<NonNullable<Extract<Awaited<ReturnType<typeof match.send>>, { status: "done" }>["created"]["players"]>, Id<"players">[]>>();
// @ts-expect-error an ordinary string is not a row ID
export const untypedTarget: Code<typeof player>["links"]["match.PLAYER_LEFT"] = () => "player";
export const frozenState: Effect<typeof booking, "cancel"> = async (_ctx, { state }) => {
  // @ts-expect-error callback inputs are readonly
  state.kind = "held";
  return { kind: "cancelled", refunded: 0, cancelledAt: 0 };
};
export const nestedFunctions: Effect<typeof booking, "cancel"> = async (effectCtx) => {
  // @ts-expect-error effects have no nested mutation runner
  void effectCtx.runMutation;
  // @ts-expect-error effects have no nested query runner
  void effectCtx.runQuery;
  return { kind: "cancelled", refunded: 0, cancelledAt: 0 };
};
// Operators need the internal brand. The casted fixture checks the runtime too.
export async function publicOperatorsRefused() {
  // @ts-expect-error operators require the catalog's internal brand
  await machines.failedTimers(ctx, { paginationOpts: { numItems: 100, cursor: null } });
  // @ts-expect-error operators require the catalog's internal brand
  await machines.pruneHistory(ctx, { before: 0 });
  // @ts-expect-error operators require the catalog's internal brand
  await machines.rearmTimer(ctx, { machine: "booking", id: bookingId, event: "HOLD_LAPSED" });
  // @ts-expect-error operators require the catalog's internal brand
  await machines.deliver(ctx, { machine: "booking", id: bookingId, event: "HOLD_LAPSED" });
}

defineMachine(schema, {
  ...bookingBase,
  states: {
    start: { on: { REQUEST: { to: "held" } } }, ...bookingEnds,
    held: { on: {
      // @ts-expect-error a transition can't target its own state
      REQUEST: { to: "held" },
    } },
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true } });

defineMachine(schema, {
  ...bookingBase,
  states: {
    // @ts-expect-error an empty list cannot silently accept the birth event
    start: { on: { REQUEST: [] } }, ...bookingEnds,
  },
}, { callers: { customer: () => true }, guards: { placeFree: () => true } });

type DeliveryRef = NonNullable<Parameters<typeof defineMachines<typeof schema>>[2]["deliver"]>;
// @ts-expect-error isolated deliveries must use an internal mutation reference
export const publicDelivery: DeliveryRef = makeFunctionReference("machines:deliver");
