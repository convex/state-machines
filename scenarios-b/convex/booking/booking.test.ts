import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, initConvexTest } from "../test.setup";
import { booking, HOLD_MS, OFFER_MS } from "./booking";

// Scenario 6: holds, payment, the waitlist and its offers, on convex-test's
// fake clock and real scheduler.

type BookingEvent = Parameters<typeof booking.send>[2];
const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const PAY = (paymentId = "pay_1") => ({ type: "PAY", paymentId }) as const;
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
    t.mutation(api.booking.functions.send, { bookingId, event });
  const state = async (bookingId: Id<"bookings">) =>
    (await t.run((ctx) => ctx.db.get("bookings", bookingId)))!.state;
  const statuses = async (...ids: Id<"bookings">[]) => Promise.all(ids.map(async (id) => (await state(id)).status));
  return { t, slotId, request, send, state, statuses };
}

describe("a booking", () => {
  test("is held, paid for, checked in and completed, and each state holds only its own data", async () => {
    const b = await setup(2);
    const mia = await b.request("Mia");
    expect(await b.state(mia)).toEqual({
      status: "held",
      timer: { job: expect.any(String), dueAt: Date.now() + HOLD_MS, attempt: 0 },
    });

    await advance(b.t, HOLD_MS - 60_000);
    expect((await b.send(mia, PAY())).status).toBe("transitioned");
    expect(await b.state(mia)).toEqual({ status: "confirmed", paymentId: "pay_1", paid: 40 });

    // Paying dropped the hold's timer, so its delivery finds nothing to fire.
    await advance(b.t, 2 * 60_000);
    expect((await b.state(mia)).status).toBe("confirmed");

    await b.send(mia, { type: "CHECK_IN" });
    await b.send(mia, { type: "COMPLETE" });
    expect(await b.state(mia)).toEqual({ status: "completed", paymentId: "pay_1", completedAt: Date.now() });
  });

  test("a hold runs out after 10 minutes, and paying after that is refused", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await advance(b.t, HOLD_MS);
    expect(await b.state(mia)).toEqual({ status: "expired", lapsed: "hold" });
    expect(await b.send(mia, PAY())).toMatchObject({
      status: "rejected",
      code: "not_accepted",
      reasons: ["Expired is final. Nothing more can happen."],
    });
  });

  test("a no-show can only be marked once the slot has started", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await b.send(mia, PAY());
    expect(await b.send(mia, { type: "NO_SHOW" })).toMatchObject({
      status: "rejected",
      code: "guard_blocked",
      reasons: ["The slot hasn't started yet."],
    });
    await advance(b.t, 2 * HOUR);
    expect((await b.send(mia, { type: "NO_SHOW" })).status).toBe("transitioned");
    expect((await b.state(mia)).status).toBe("no_show");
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
    const all = await b.statuses(...ids);
    expect(all.filter((status) => status === "held")).toHaveLength(3);
    expect(all.filter((status) => status === "waitlisted")).toHaveLength(9);
    // The first three in, in order.
    expect(all.slice(0, 3)).toEqual(["held", "held", "held"]);
  });

  test("cancelling a confirmed booking offers its place to the first in line, for 15 minutes", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    await b.send(mia, PAY());
    const ann = await b.request("Ann");
    await advance(b.t, 1_000);
    const bo = await b.request("Bo");
    expect(await b.statuses(ann, bo)).toEqual(["waitlisted", "waitlisted"]);

    const cancelled = await b.send(mia, { type: "CANCEL" });
    expect(cancelled).toMatchObject({ status: "transitioned", to: "cancelled" });
    expect(await b.state(mia)).toEqual({ status: "cancelled", refunded: 40, cancelledAt: Date.now() });
    // The follow-up offered it in the same mutation.
    expect(await b.state(ann)).toEqual({
      status: "offered",
      offeredAt: Date.now(),
      timer: { job: expect.any(String), dueAt: Date.now() + OFFER_MS, attempt: 0 },
    });
    expect((await b.state(bo)).status).toBe("waitlisted");

    // Ann takes it.
    await b.send(ann, PAY("pay_2"));
    expect(await b.statuses(ann, bo)).toEqual(["confirmed", "waitlisted"]);
  });

  test("an offer that runs out goes to the next in line, and an expired hold frees its place too", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    expect(await b.statuses(mia, ann, bo)).toEqual(["held", "waitlisted", "waitlisted"]);

    // Mia never pays: her hold runs out and Ann is offered the place.
    await advance(b.t, HOLD_MS);
    expect(await b.statuses(mia, ann, bo)).toEqual(["expired", "offered", "waitlisted"]);
    // Ann doesn't answer: after 15 minutes it's Bo's.
    await advance(b.t, OFFER_MS);
    expect(await b.state(ann)).toEqual({ status: "expired", lapsed: "offer" });
    expect((await b.state(bo)).status).toBe("offered");
    // A new customer can't jump the line while an offer holds the place.
    const cy = await b.request("Cy");
    expect((await b.state(cy)).status).toBe("waitlisted");
  });

  test("OFFER from anyone is safe: its guards check the place and the line", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    expect(await b.send(bo, { type: "OFFER" })).toMatchObject({
      status: "rejected",
      reasons: ["The slot is full."],
    });
    // A plain `booking.send` skips the follow-up: the place Mia frees isn't
    // offered to anyone, and a new request still joins the line. This is
    // the cost of the follow-up workaround.
    await b.t.run((ctx) => booking.send(ctx, mia, { type: "CANCEL" }));
    expect(await b.statuses(ann, bo)).toEqual(["waitlisted", "waitlisted"]);
    expect((await b.state(await b.request("Cy"))).status).toBe("waitlisted");
    // Only the first in line can be offered it.
    expect(await b.send(bo, { type: "OFFER" })).toMatchObject({
      status: "rejected",
      reasons: ["Someone joined the waitlist before this booking."],
    });
    expect((await b.send(ann, { type: "OFFER" })).status).toBe("transitioned");
  });

  test("leaving the waitlist frees nothing, and the next offer still goes in order", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    const bo = await b.request("Bo");
    await b.send(ann, { type: "CANCEL" });
    expect(await b.state(ann)).toEqual({ status: "cancelled", refunded: 0, cancelledAt: Date.now() });
    expect(await b.statuses(mia, bo)).toEqual(["held", "waitlisted"]);
    await b.send(mia, { type: "CANCEL" });
    expect((await b.state(bo)).status).toBe("offered");
  });
});

describe("what inspect and the write guard say", () => {
  test("inspect gives every button an answer", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const steps = (await b.t.query(api.booking.functions.nextSteps, { bookingId: mia }))!;
    expect(steps.timer).toMatchObject({ to: "expired", label: "Hold runs out" });
    const byEvent = Object.fromEntries(steps.events.map((step) => [step.event, step]));
    expect(byEvent.PAY).toMatchObject({ allowed: true, to: "confirmed" });
    expect(byEvent.CANCEL).toMatchObject({ allowed: true, to: "cancelled" });
    expect(byEvent.CHECK_IN.reasons).toEqual([
      `"Check in" isn't possible while Held. It's possible from Confirmed.`,
    ]);
  });

  test("an agent's shortcut, offering the place by writing the state, is refused", async () => {
    const b = await setup(1);
    const mia = await b.request("Mia");
    const ann = await b.request("Ann");
    await b.send(mia, { type: "CANCEL" });
    expect(
      await codeOf(
        b.t.mutation(patch, { table: "bookings", id: ann, value: { state: { status: "confirmed", paymentId: "x", paid: 0 } } }),
      ),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // The app's own fields are the app's.
    await b.t.mutation(patch, { table: "bookings", id: ann, value: { customer: "Ann Lee" } });
  });
});
