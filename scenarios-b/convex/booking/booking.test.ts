import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, asServer, codeOf, historyOf, initConvexTest } from "../test.setup";
import { booking, HOLD_MS, OFFER_MS } from "./booking";

// Scenario 6: holds, payment, the waitlist and its offers, on convex-test's
// fake clock and real scheduler.

type BookingEvent = Parameters<typeof booking.send>[2];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOUR = 60 * 60_000;

async function setup(capacity: number) {
  const t = initConvexTest();
  const slotId = await t.mutation(api.booking.functions.createSlot, {
    label: "Pottery, Saturday 10am",
    startsAt: Date.now() + 2 * HOUR,
    capacity,
    price: 40,
  });
  const request = async (customer: string) =>
    (await t.mutation(api.booking.functions.request, { slotId, customer })).id;
  const send = (bookingId: Id<"bookings">, event: BookingEvent) =>
    t.mutation(api.booking.functions.send, { bookingId, event: event as never });
  // The payment provider's webhook.
  const pay = (bookingId: Id<"bookings">, paymentId = "pay_1") =>
    t.mutation(internal.booking.functions.paid, { bookingId, paymentId });
  const state = async (bookingId: Id<"bookings">) =>
    (await t.run((ctx) => ctx.db.get("bookings", bookingId)))!.state;
  const kinds = async (...ids: Id<"bookings">[]) => Promise.all(ids.map(async (id) => (await state(id)).kind));
  return { t, slotId, request, send, pay, state, kinds };
}

describe("a booking", () => {
  test("is held, paid for, checked in and completed, and each state holds only its own data", async () => {
    const b = await setup(2);
    const mia = await b.request("Mia");
    // No timer on the row: the machineStore component keeps it.
    expect(await b.state(mia)).toEqual({ kind: "held" });

    await advance(b.t, HOLD_MS - 60_000);
    expect((await b.pay(mia)).status).toBe("done");
    expect(await b.state(mia)).toEqual({ kind: "confirmed", paymentId: "pay_1", paid: 40 });

    // Paying left `held`, which cancelled its timer.
    await advance(b.t, 2 * 60_000);
    expect((await b.state(mia)).kind).toBe("confirmed");

    await b.send(mia, { type: "CHECK_IN" });
    await b.send(mia, { type: "COMPLETE" });
    expect(await b.state(mia)).toEqual({ kind: "completed", paymentId: "pay_1", completedAt: Date.now() });
  });

  test("a hold runs out after 10 minutes, and paying after that is refused", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await advance(b.t, HOLD_MS);
    expect(await b.state(mia)).toEqual({ kind: "expired", lapsed: "hold" });
    expect(await b.pay(mia)).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Expired is final. Nothing more can happen."],
    });
  });

  test("a customer can't say they paid: PAY is a server event", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    // The public endpoint's validator is the machine's public events.
    expect(await codeOf(b.send(mia, { type: "PAY", paymentId: "made_up" }))).toMatch(/Validator error/);
    // And a public mutation that calls the machine itself is refused at runtime.
    expect(
      await codeOf(b.t.run((ctx) => booking.send(ctx as never, mia, { type: "PAY", paymentId: "made_up" }))),
    ).toBe("SERVER_EVENT");
    expect((await b.state(mia)).kind).toBe("held");
  });

  test("a no-show can only be marked once the slot has started", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await b.pay(mia);
    expect(await b.send(mia, { type: "NO_SHOW" })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["The slot hasn't started yet."],
    });
    await advance(b.t, 2 * HOUR);
    expect((await b.send(mia, { type: "NO_SHOW" })).status).toBe("done");
    expect((await b.state(mia)).kind).toBe("no_show");
  });
});

describe("capacity and the waitlist", () => {
  test("a full slot puts requests on the waitlist, and never overbooks", async () => {
    const b = await setup(3);
    // At once. convex-test runs mutations one at a time, so this checks the
    // guards' arithmetic; under real concurrency, Convex's serializable
    // mutations make two REQUESTs that counted the same places conflict,
    // and one counts again (see the README for a run on a local backend).
    const ids = await Promise.all(Array.from({ length: 12 }, (_, index) => b.request(`Customer ${index}`)));
    const all = await b.kinds(...ids);
    expect(all.filter((kind) => kind === "held")).toHaveLength(3);
    expect(all.filter((kind) => kind === "waitlisted")).toHaveLength(9);
    // The first three in, in order.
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
    // One step, two bookings: the link is in the result, and in the diagram.
    expect(cancelled).toMatchObject({
      status: "done",
      to: "cancelled",
      sent: [{ machine: "booking", id: ann, event: "OFFER", status: "done", to: "offered" }],
    });
    expect(await b.state(mia)).toEqual({ kind: "cancelled", refunded: 40, cancelledAt: Date.now() });
    expect(await b.state(ann)).toEqual({ kind: "offered", offeredAt: Date.now() });
    expect((await b.state(bo)).kind).toBe("waitlisted");
    const steps = await b.t.query(api.booking.functions.nextSteps, { bookingId: ann });
    expect(steps!.timers).toMatchObject([{ event: "OFFER_LAPSED", dueAt: Date.now() + OFFER_MS, stuck: false }]);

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
    // No caller can send it: not the public endpoint, and not the server.
    expect(await codeOf(b.send(bo, { type: "OFFER" } as never))).toMatch(/Validator error/);
    expect(await codeOf(b.t.run((ctx) => booking.send(asServer(ctx), bo, { type: "OFFER" } as never)))).toBe(
      "INVALID_EVENT",
    );
    // v2's follow-up only ran where it was wired in, so a plain `send` left
    // Mia's place free with two people waiting. The link is the step's own.
    await b.t.run((ctx) => booking.send(ctx, mia, { type: "CANCEL" }));
    expect(await b.kinds(ann, bo)).toEqual(["offered", "waitlisted"]);
    expect((await b.state(await b.request("Cy"))).kind).toBe("waitlisted");
  });

  test("a refused offer doesn't roll the cancel back, and with no history nothing records it", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    // Say OFFER's guards refuse (a bug in the sender, or a race they lose).
    vi.spyOn(booking.implementation.guards, "firstInLine").mockImplementationOnce(async () => false);
    expect(await b.send(mia, { type: "CANCEL" })).toMatchObject({
      status: "done",
      sent: [{ machine: "booking", id: ann, status: "rejected", reasons: ["Someone joined the waitlist before this booking."] }],
    });
    // The place is free and Ann is still waiting. Only the caller's result
    // says so: this machine keeps no history, so the refusal isn't recorded,
    // and nothing offers the place again.
    expect(await b.kinds(mia, ann)).toEqual(["cancelled", "waitlisted"]);
    expect(await historyOf(b.t, "booking", ann)).toEqual([]);
    expect((await b.state(await b.request("Cy"))).kind).toBe("waitlisted");
  });

  test("leaving the waitlist frees nothing, and the next offer still goes in order", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    // Leaving the line sends nothing: only a place-taking state offers its place.
    expect(await b.send(ann, { type: "CANCEL" })).toMatchObject({ status: "done", sent: [] });
    expect(await b.state(ann)).toEqual({ kind: "cancelled", refunded: 0, cancelledAt: Date.now() });
    expect(await b.kinds(mia, bo)).toEqual(["held", "waitlisted"]);
    await b.send(mia, { type: "CANCEL" });
    expect((await b.state(bo)).kind).toBe("offered");
  });
});

describe("what inspect and the write guard say", () => {
  test("inspect gives every button an answer, and lists the hold's timer", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const steps = (await b.t.query(api.booking.functions.nextSteps, { bookingId: mia }))!;
    expect(steps.timers).toMatchObject([{ event: "HOLD_LAPSED", dueAt: Date.now() + HOLD_MS, attempt: 0, stuck: false }]);
    const byEvent = Object.fromEntries(steps.events.map((step) => [step.event, step]));
    // PAY is listed as a server event; OFFER isn't listed at all.
    expect(byEvent.PAY).toMatchObject({ caller: "server", allowed: "needs_input", to: "confirmed" });
    expect(byEvent.OFFER).toBeUndefined();
    expect(byEvent.CANCEL).toMatchObject({ allowed: true, to: "cancelled" });
    expect(byEvent.CHECK_IN.reasons).toEqual([`"Check in" isn't possible while Held. It's possible from Confirmed.`]);
  });

  test("an agent's shortcut, offering the place by writing the state, is refused", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    await b.send(mia, { type: "CANCEL" });
    expect(
      await codeOf(
        b.t.mutation(patch, { table: "bookings", id: ann, value: { state: { kind: "confirmed", paymentId: "x", paid: 0 } } }),
      ),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // The app's own fields are the app's.
    await b.t.mutation(patch, { table: "bookings", id: ann, value: { customer: "Ann Lee" } });
  });
});
