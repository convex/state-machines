import { callbacks } from "../../capture.setup";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, historyOf, initConvexTest, jobOf, timersOf } from "../test.setup";
import { booking, HOLD_MS, OFFER_MS } from "./booking";

// Scenario 6: holds, payment, the waitlist and its offers, on convex-test's
// fake clock and real scheduler.

type CustomerEvent = (typeof booking)["events"]["customer"]["type"];
type DeskEvent = (typeof booking)["events"]["desk"]["type"];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>("writes.fixture:patch");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOUR = 60 * 60_000;
const DESK = { subject: "desk_1", role: "desk" };

async function setup(capacity: number) {
  const t = initConvexTest();
  const slotId = await t.mutation(api.booking.functions.createSlot, {
    label: "Pottery, Saturday 10am",
    startsAt: Date.now() + 2 * HOUR,
    capacity,
    price: 40,
  });
  // Each customer is signed in as themselves: the identity's subject is their name.
  const as = (customer: string) => t.withIdentity({ subject: customer });
  const customers = new Map<string, string>();
  const request = async (customer: string) => {
    const result = await as(customer).mutation(api.booking.functions.request, { slotId, customer });
    if (result.status !== "done") throw new Error(`${customer} wasn't booked: ${JSON.stringify(result)}`);
    customers.set(result.id, customer);
    return result.id;
  };
  const send = (bookingId: Id<"bookings">, event: CustomerEvent, customer = customers.get(bookingId)!) =>
    as(customer).mutation(api.booking.functions.send, { bookingId, event });
  const desk = (bookingId: Id<"bookings">, event: DeskEvent) => t.withIdentity(DESK).mutation(api.booking.functions.desk, { bookingId, event });
  // The payment provider's webhook.
  const pay = (bookingId: Id<"bookings">, paymentId = "pay_1") => t.mutation(internal.booking.functions.paid, { bookingId, paymentId });
  const state = async (bookingId: Id<"bookings">) => (await t.run((ctx) => ctx.db.get("bookings", bookingId)))!.state;
  const kinds = async (...ids: Id<"bookings">[]) => Promise.all(ids.map(async (id) => (await state(id)).kind));
  return { t, slotId, as, request, send, desk, pay, state, kinds };
}

describe("a booking", () => {
  test("is held, paid for, checked in and completed, and history says who sent each step", async () => {
    const b = await setup(2);
    const mia = await b.request("Mia");
    // Born held by its start's guards, in one call. No timer on the row.
    expect(await b.state(mia)).toEqual({ kind: "held" });

    await advance(b.t, HOLD_MS - 60_000);
    expect((await b.pay(mia)).status).toBe("done");
    expect(await b.state(mia)).toEqual({ kind: "confirmed", paymentId: "pay_1", paid: 40 });

    // Paying left `held`, which cancelled its timer.
    await advance(b.t, 2 * 60_000);
    expect((await b.state(mia)).kind).toBe("confirmed");

    await b.desk(mia, { type: "CHECK_IN" });
    await b.desk(mia, { type: "COMPLETE" });
    expect(await b.state(mia)).toEqual({ kind: "completed", paymentId: "pay_1", completedAt: Date.now() });
    expect((await historyOf(b.t, "booking", mia)).reverse().map(({ event, from, to, by }) => [event, from, to, by])).toEqual([
      ["REQUEST", "start", "held", "customer"],
      ["PAY", "held", "confirmed", "server"],
      ["CHECK_IN", "confirmed", "checked_in", "desk"],
      ["COMPLETE", "checked_in", "completed", "desk"],
    ]);
  });

  test("a hold runs out after 10 minutes, and paying after that is refused", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await advance(b.t, HOLD_MS);
    expect(await b.state(mia)).toEqual({ kind: "expired", lapsed: "hold" });
    expect(await b.pay(mia)).toMatchObject({
      status: "rejected",
      code: "NOT_ACCEPTED",
      reasons: ["expired is final. Nothing more can happen."],
    });
  });

  test("the app retains the optional expected-state check that v6 deleted", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const held = await b.state(mia);
    await b.pay(mia);
    expect(await b.as("Mia").mutation(api.booking.functions.send, { bookingId: mia, event: { type: "CANCEL" }, expectedState: held })).toEqual({ status: "stale" });
    expect((await b.state(mia)).kind).toBe("confirmed");
    expect(await b.send(mia, { type: "CANCEL" })).toMatchObject({ status: "done" });
  });

  test("a customer can't say they paid: PAY is a server event", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    // The endpoint's validator is the customer's events.
    expect(await codeOf(b.send(mia, { type: "PAY", paymentId: "made_up" } as never))).toMatch(/Validator error/);
    // And `send` itself refuses it, whoever calls it.
    expect(await codeOf(b.as("Mia").run((ctx) => booking.send(ctx, mia, { type: "PAY", paymentId: "made_up" } as never)))).toBe("INTERNAL_ONLY");
    expect((await b.state(mia)).kind).toBe("held");
  });

  test("a no-show can only be marked once the slot has started", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await b.pay(mia);
    expect(await b.desk(mia, { type: "NO_SHOW" })).toMatchObject({
      status: "rejected",
      code: "GUARD_BLOCKED",
      reasons: ["The slot hasn't started yet."],
    });
    await advance(b.t, 2 * HOUR);
    expect((await b.desk(mia, { type: "NO_SHOW" })).status).toBe("done");
    expect((await b.state(mia)).kind).toBe("no_show");
  });
});

describe("who may send what", () => {
  test("only a booking's customer can cancel it, only the desk checks in, and nobody books for someone else", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await b.pay(mia);
    // v3's endpoints took anyone's CANCEL for any booking.
    expect(await b.send(mia, { type: "CANCEL" }, "Sam")).toEqual({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only the customer who made this booking can do that."],
    });
    expect(await b.as("Mia").mutation(api.booking.functions.desk, { bookingId: mia, event: { type: "CHECK_IN" } })).toMatchObject({
      code: "NOT_ALLOWED",
      reasons: ["Only the front desk can do that."],
    });
    // The role's check runs on create too, against the fields the row would have.
    expect(await b.as("Sam").mutation(api.booking.functions.request, { slotId: b.slotId, customer: "Mia" })).toMatchObject({
      status: "rejected",
      code: "NOT_ALLOWED",
    });
    expect((await b.state(mia)).kind).toBe("confirmed");
  });
});

describe("capacity and the waitlist", () => {
  test("a full slot puts requests on the waitlist, and never overbooks", async () => {
    const b = await setup(3);
    // At once. convex-test runs mutations one at a time, so this checks the
    // guards' arithmetic; under real concurrency, Convex's serializable
    // mutations make two REQUESTs that counted the same places conflict,
    // and one counts again (scripts/concurrency.ts, on a local backend).
    const ids = await Promise.all(Array.from({ length: 12 }, (_, index) => b.request(`Customer ${index}`)));
    const all = await b.kinds(...ids);
    expect(all.filter((kind) => kind === "held")).toHaveLength(3);
    expect(all.filter((kind) => kind === "waitlisted")).toHaveLength(9);
    expect(all.slice(0, 3)).toEqual(["held", "held", "held"]);
  });

  test("cancelling a confirmed booking offers its place to the first in line, for 15 minutes", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await b.pay(mia);
    const ann = await b.request("Ann");
    await advance(b.t, 1_000);
    const bo = await b.request("Bo");
    expect(await b.kinds(ann, bo)).toEqual(["waitlisted", "waitlisted"]);

    const cancelled = await b.send(mia, { type: "CANCEL" });
    // One step, two bookings: the link is in the history and the diagram.
    expect(cancelled).toMatchObject({
      status: "done",
      to: "cancelled",
    });
    expect(await b.state(mia)).toEqual({ kind: "cancelled", refunded: 40, cancelledAt: Date.now() });
    expect(await b.state(ann)).toEqual({ kind: "offered", offeredAt: Date.now() });
    expect((await b.state(bo)).kind).toBe("waitlisted");
    const steps = await b.t.withIdentity({ subject: "Ann" }).query(api.booking.functions.nextSteps, { bookingId: ann });
    expect(steps!.timers).toEqual([{ event: "OFFER_LAPSED", dueAt: Date.now() + OFFER_MS }]);
    expect((await historyOf(b.t, "booking", ann))[0]).toMatchObject({ event: "OFFER", by: `booking:${mia}` });

    // Ann takes it.
    await b.pay(ann, "pay_2");
    expect(await b.kinds(ann, bo)).toEqual(["confirmed", "waitlisted"]);
  });

  test("an offer that runs out goes to the next in line, and an expired hold frees its place too", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    expect(await b.kinds(mia, ann, bo)).toEqual(["held", "waitlisted", "waitlisted"]);

    // Mia never pays: her hold runs out and Ann is offered the place.
    await advance(b.t, HOLD_MS);
    expect(await b.kinds(mia, ann, bo)).toEqual(["expired", "offered", "waitlisted"]);
    // Ann doesn't answer: after 15 minutes it's Bo's.
    await advance(b.t, OFFER_MS);
    expect(await b.state(ann)).toEqual({ kind: "expired", lapsed: "offer" });
    expect((await b.state(bo)).kind).toBe("offered");
    // A new customer can't jump the line while an offer holds the place.
    const cy = await b.request("Cy");
    expect((await b.state(cy)).kind).toBe("waitlisted");
  });

  test("only a booking can send OFFER, and a plain send can't skip it", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    // No caller can send it: not the endpoint, not `send`, and not the server.
    expect(await codeOf(b.send(bo, { type: "OFFER" } as never))).toMatch(/Validator error/);
    expect(await codeOf(b.t.run((ctx) => booking.send(ctx, bo, { type: "OFFER" } as never)))).toBe("INVALID_EVENT");
    // The link is the transition's own, sent by the library: a plain `send`
    // can't skip it, as v2's follow-up could be skipped.
    await b.as("Mia").run((ctx) => booking.send(ctx, mia, { type: "CANCEL" }));
    expect(await b.kinds(ann, bo)).toEqual(["offered", "waitlisted"]);
    expect((await b.state(await b.request("Cy"))).kind).toBe("waitlisted");
  });

  test("a refused offer doesn't roll the cancel back, and the canceller's history records it", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    // Say OFFER's guards refuse (a bug in the sender, or a race it lost).
    vi.spyOn(callbacks(booking).guards, "firstInLine").mockImplementationOnce(async () => false);
    expect(await b.send(mia, { type: "CANCEL" })).toMatchObject({
      status: "done",
    });
    // The place is free and Ann is still waiting, as in v3, but now it's on
    // the record whether or not anyone asked for history. Nothing offers it again.
    expect(await b.kinds(mia, ann)).toEqual(["cancelled", "waitlisted"]);
    expect((await historyOf(b.t, "booking", mia))[0]).toMatchObject({
      event: "CANCEL",
      kind: "ignored", reasons: [`booking ${ann} refused OFFER: Someone joined the waitlist before this booking.`],
    });
  });

  test("an OFFER bug fails cancellation and rolls back both machines and receiver writes", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    vi.spyOn(callbacks(booking).effects, "offerPlace").mockImplementationOnce(async (ctx, { row }) => {
      await ctx.db.patch("slots", row.slotId, { price: 999 });
      throw new Error("Offer implementation broke.");
    });
    const history = await historyOf(b.t, "booking", mia);
    const timer = await timersOf(b.t, "booking", mia);
    expect(await codeOf(b.send(mia, { type: "CANCEL" }))).toBe("Offer implementation broke.");
    expect(await b.kinds(mia, ann)).toEqual(["held", "waitlisted"]);
    expect((await b.t.run((ctx) => ctx.db.get("slots", b.slotId)))!.price).toBe(40);
    expect(await historyOf(b.t, "booking", mia)).toEqual(history);
    expect(await timersOf(b.t, "booking", mia)).toEqual(timer);
    // v7 keeps the failure visible. Once fixed, retry the whole cancellation.
    expect(await b.send(mia, { type: "CANCEL" })).toMatchObject({ status: "done" });
    expect(await b.kinds(mia, ann)).toEqual(["cancelled", "offered"]);
  });

  test("an OFFER bug fails a hold timer until an operator rearms it", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const history = await historyOf(b.t, "booking", mia);
    vi.spyOn(callbacks(booking).effects, "offerPlace").mockImplementationOnce(async (ctx, { row }) => {
      await ctx.db.patch("slots", row.slotId, { price: 999 });
      throw new Error("Offer implementation broke.");
    });
    await advance(b.t, HOLD_MS + 1);
    expect(await b.kinds(mia, ann)).toEqual(["held", "waitlisted"]);
    expect((await b.t.run((ctx) => ctx.db.get("slots", b.slotId)))!.price).toBe(40);
    expect(await historyOf(b.t, "booking", mia)).toEqual(history);
    expect(await b.t.mutation(internal.machines.overdueTimers, {})).toMatchObject([
      { machine: "booking", id: mia, event: "HOLD_LAPSED", jobState: "failed" },
    ]);
    await b.t.mutation(internal.machines.rearmTimer, { machine: "booking", id: mia, event: "HOLD_LAPSED" });
    await advance(b.t, 1);
    expect(await b.kinds(mia, ann)).toEqual(["expired", "offered"]);
    expect(await b.t.mutation(internal.machines.overdueTimers, {})).toEqual([]);
  });

  test("a slot whose capacity was lowered: the hold still lapses, and the offer it can't make is on the record", async () => {
    const b = await setup(2);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    await b.pay(ann);
    const bo = await b.request("Bo");
    // The organiser lowers the capacity: app data, an ordinary patch.
    await b.t.mutation(patch, { table: "slots", id: b.slotId, value: { capacity: 1 } });

    // Mia's hold lapses. The place it frees isn't free at the new capacity,
    // so Bo's placeFree refuses OFFER. That's a real outcome, not a bug: with
    // a rollback `onRefused`, the timer's step would throw LINK_REFUSED and
    // roll back, the hold would stay `held` with a failed job, and rearming
    // it would refuse again. v5 now refuses that timer policy at definition time.
    await advance(b.t, HOLD_MS);
    expect(await b.kinds(mia, ann, bo)).toEqual(["expired", "confirmed", "waitlisted"]);
    expect(await jobOf(b.t, "booking", mia, "HOLD_LAPSED")).toBe("none");
    expect((await historyOf(b.t, "booking", mia))[0]).toMatchObject({
      event: "HOLD_LAPSED",
      by: "timer",
      kind: "ignored", reasons: [`booking ${bo} refused OFFER: The slot is full.`],
    });
  });

  test("leaving the waitlist frees nothing, and the next offer still goes in order", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    // Leaving the line sends nothing: only a place-taking state's CANCEL declares the link.
    expect(await b.send(ann, { type: "CANCEL" })).toMatchObject({ status: "done" });
    expect(await b.state(ann)).toEqual({ kind: "cancelled", refunded: 0, cancelledAt: Date.now() });
    expect(await b.kinds(mia, bo)).toEqual(["held", "waitlisted"]);
    await b.send(mia, { type: "CANCEL" });
    expect((await b.state(bo)).kind).toBe("offered");
  });
});

describe("what inspect and the write guard say", () => {
  test("inspect gives each caller their own buttons, and lists the hold's timer", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const steps = async (identity: { subject: string; role?: string }) =>
      (await b.t.withIdentity(identity).query(api.booking.functions.nextSteps, { bookingId: mia }))!;
    const asMia = await steps({ subject: "Mia" });
    expect(asMia.timers).toEqual([{ event: "HOLD_LAPSED", dueAt: Date.now() + HOLD_MS }]);
    // Mia's buttons are the customer's: no PAY (the server's), no OFFER (a booking's), no desk events.
    expect(asMia.events.map((step) => [step.event, step.allowed])).toEqual([
      ["CANCEL", true],
    ]);
    const atDesk = await steps(DESK);
    expect(atDesk.events.find((step) => step.event === "CHECK_IN")!.reasons).toEqual([`CHECK_IN isn't possible while held. It's possible from confirmed.`]);
    expect(await steps({ subject: "Sam" })).toBeNull();
  });

  test("an agent's shortcut, offering the place by writing the state, is refused", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    await b.send(mia, { type: "CANCEL" });
    expect(
      await codeOf(b.t.mutation(patch, { table: "bookings", id: ann, value: { state: { kind: "confirmed", paymentId: "x", paid: 0 } } })),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // The app's own fields are the app's.
    expect(await codeOf(b.t.mutation(patch, { table: "bookings", id: ann, value: { customer: "Ann Lee" } }))).toBe("ok");
  });
});
