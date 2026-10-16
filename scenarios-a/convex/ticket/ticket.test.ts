import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, created, historyOf, initConvexTest, internalRun, errorOf, timersOf } from "../test.setup";
import { AUTO_CLOSE_MS, DAY, HOUR, lifecycle } from "./ticket";

// Scenario 4: a support ticket, with three machines on one row: the
// lifecycle, and two SLA clocks it tells with typed links. On fake time.

type AgentEvent = (typeof api.ticket.tickets.agent)["_args"]["event"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup(priority: "normal" | "urgent" = "urgent") {
  const t = initConvexTest();
  const cara = t.withIdentity({ subject: "cara" });
  const sam = t.withIdentity({ subject: "sam", roles: ["agent"] });
  const id = await created(cara.mutation(api.ticket.tickets.open, { subject: "Can't log in", priority }));
  const row = () => t.run(async (ctx) => (await ctx.db.get("tickets", id))!);
  const agent = (event: AgentEvent, ticketId: Id<"tickets"> = id) => sam.mutation(api.ticket.tickets.agent, { ticketId, event });
  const reply = () => cara.mutation(api.ticket.tickets.customerReply, { ticketId: id });
  const timers = (machine: "firstResponse" | "resolution") => timersOf(t, machine, id);
  return { t, cara, sam, id, row, agent, reply, timers };
}

describe("the clocks", () => {
  test("first response met; the resolution clock stops while waiting on the customer, then solved and closed", async () => {
    const s = await setup("urgent");
    const openedAt = Date.now();
    // create started all three, the clocks running from the priority.
    expect(await s.row()).toMatchObject({
      lifecycleState: { kind: "open" },
      firstResponseState: { kind: "due", dueAt: openedAt + HOUR },
      resolutionState: { kind: "running", dueAt: openedAt + 4 * HOUR },
    });
    expect(await s.timers("firstResponse")).toMatchObject([{ event: "MISSED", dueAt: openedAt + HOUR }]);
    expect(await s.timers("resolution")).toMatchObject([{ event: "MISSED", dueAt: openedAt + 4 * HOUR }]);

    await advance(s.t, 30 * 60_000);
    // One step, three machines: the lifecycle tells both clocks.
    expect(await s.agent({ type: "ASK_CUSTOMER" })).toMatchObject({
      from: "open",
      to: "pending_customer",
    });
    expect((await s.row()).resolutionState).toEqual({ kind: "paused", remainingMs: 3.5 * HOUR });

    // Two days with the customer, well past 4 hours: nothing breaches.
    await advance(s.t, 2 * DAY, 60_000);
    expect((await s.row()).resolutionState.kind).toBe("paused");
    await s.reply();
    const resumedAt = Date.now();
    expect((await s.row()).resolutionState).toEqual({ kind: "running", dueAt: resumedAt + 3.5 * HOUR });
    expect(await s.timers("resolution")).toMatchObject([{ event: "MISSED", dueAt: resumedAt + 3.5 * HOUR }]);

    await advance(s.t, HOUR, 60_000);
    // The first response was met already, so that clock refuses the news.
    expect(await s.agent({ type: "SOLVE" })).toMatchObject({
      to: "solved",
    });
    expect((await s.row()).resolutionState).toEqual({ kind: "met", remainingMs: 2.5 * HOUR });
    await advance(s.t, AUTO_CLOSE_MS + 60_000, 60 * 60_000);
    expect((await s.row()).lifecycleState).toEqual({ kind: "closed", closedAt: expect.any(Number) });
  });

  test("no reply in time breaches the first response; a later refusal is recorded in the sender's history", async () => {
    const s = await setup("normal");
    await advance(s.t, 8 * HOUR + 60_000, 60_000);
    expect((await s.row()).firstResponseState).toEqual({ kind: "breached", breachedAt: expect.any(Number) });
    expect(await s.agent({ type: "AGENT_REPLY" })).toMatchObject({
      status: "done",
      from: "open",
      to: "open",
    });
    // The clock records its birth and breach; the sender records the ignored refusal.
    expect((await historyOf(s.t, "firstResponse", s.id)).map((step) => step.event)).toEqual(["OPEN", "MISSED"]);
    expect((await historyOf(s.t, "lifecycle", s.id)).at(-1)).toMatchObject({
      event: "AGENT_REPLY",
      kind: "ignored",
      reasons: [`firstResponse ${s.id} refused RESPONDED: breached is final. Nothing more can happen.`],
    });
  });

  test("a breached resolution clock stays breached through a pause, a reply and the solve", async () => {
    const s = await setup("urgent");
    await s.agent({ type: "AGENT_REPLY" });
    await advance(s.t, 4 * HOUR + 60_000, 60_000);
    expect((await s.row()).resolutionState).toMatchObject({ kind: "breached" });
    for (const send of [() => s.agent({ type: "ASK_CUSTOMER" }), s.reply, () => s.agent({ type: "SOLVE" })])
      expect((await send()).status).toBe("done");
    expect(await s.row()).toMatchObject({
      lifecycleState: { kind: "solved" },
      firstResponseState: { kind: "met" },
      resolutionState: { kind: "breached" },
    });
  });

  test("a customer reply within 7 days reopens it with the time that was left, and the auto-close is off", async () => {
    const s = await setup("urgent");
    await advance(s.t, 59 * 60_000);
    await s.agent({ type: "SOLVE" });
    expect((await s.row()).resolutionState).toEqual({ kind: "met", remainingMs: 3 * HOUR + 60_000 });

    await advance(s.t, 3 * DAY, 60 * 60_000);
    expect(await s.reply()).toMatchObject({
      from: "solved",
      to: "open",
    });
    expect((await s.row()).resolutionState).toEqual({ kind: "running", dueAt: Date.now() + 3 * HOUR + 60_000 });
    // Past the first auto-close, and past the time that was left.
    await advance(s.t, 5 * DAY, 60 * 60_000);
    expect(await s.row()).toMatchObject({ lifecycleState: { kind: "open" }, resolutionState: { kind: "breached" } });
  });
});

describe("the edges", () => {
  test("any creator starts all three machines with the priority's clocks, without supplying states", async () => {
    const s = await setup();
    const id = await created(
      s.cara.run((ctx) => lifecycle.create(ctx, { customerId: "cara", subject: "Billing", priority: "normal" }, { type: "OPEN" })),
    );
    expect(await s.t.run((ctx) => ctx.db.get("tickets", id))).toMatchObject({
      lifecycleState: { kind: "open" },
      firstResponseState: { kind: "due", dueAt: Date.now() + 8 * HOUR },
      resolutionState: { kind: "running", dueAt: Date.now() + 3 * DAY },
    });
    expect(await timersOf(s.t, "firstResponse", id)).toHaveLength(1);
    expect(await timersOf(s.t, "resolution", id)).toHaveLength(1);
  });

  test("a customer's reply while open or on hold stays put: shared rules on each applicable state", async () => {
    const s = await setup();
    expect(await s.reply()).toMatchObject({ status: "done", from: "open", to: "open" });
    await s.agent({ type: "HOLD", reason: "Waiting on the vendor" });
    expect(await s.reply()).toMatchObject({ status: "done", from: "on_hold", to: "on_hold" });
    expect((await s.row()).lifecycleState).toEqual({ kind: "on_hold", reason: "Waiting on the vendor" });
  });

  test("only agents work a ticket, and only its customer replies", async () => {
    const s = await setup();
    expect(await s.cara.mutation(api.ticket.tickets.agent, { ticketId: s.id, event: { type: "SOLVE" } })).toMatchObject({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only support agents can do that."],
    });
    const dave = s.t.withIdentity({ subject: "dave" });
    expect(await dave.mutation(api.ticket.tickets.customerReply, { ticketId: s.id })).toMatchObject({
      status: "rejected",
      code: "NOT_ALLOWED",
      reasons: ["Only the ticket's customer can do that."],
    });
  });
});

test("forced internal purge cancels every sibling's timers and records each machine", async () => {
  const s = await setup();
  await internalRun(s.t, (ctx) => lifecycle.purge(ctx, s.id, { force: true }));
  expect(await s.t.run((ctx) => ctx.db.get("tickets", s.id))).toBeNull();
  for (const machine of ["lifecycle", "firstResponse", "resolution"]) {
    expect(await timersOf(s.t, machine, s.id)).toEqual([]);
    expect((await historyOf(s.t, machine, s.id)).at(-1)).toMatchObject({ kind: "purged", event: "", to: "", by: "server" });
  }
  await advance(s.t, 5 * HOUR);
  expect(await s.t.run((ctx) => ctx.db.query("machineTimers").collect())).toEqual([]);
});

test("purge refuses public code and unfinished siblings, then accepts a final row", async () => {
  const s = await setup();
  expect(await errorOf(s.t.run((ctx) => lifecycle.purge(ctx as never, s.id)))).toMatchObject({ code: "INTERNAL_ONLY" });
  expect(await errorOf(internalRun(s.t, (ctx) => lifecycle.purge(ctx, s.id)))).toMatchObject({ code: "NOT_FINAL" });
  expect(await s.timers("resolution")).toHaveLength(1);
  await advance(s.t, 4 * HOUR + 1_000, HOUR);
  await s.agent({ type: "SOLVE" });
  await advance(s.t, AUTO_CLOSE_MS + 1_000, HOUR);
  await internalRun(s.t, (ctx) => lifecycle.purge(ctx, s.id));
  expect(await s.t.run((ctx) => ctx.db.get("tickets", s.id))).toBeNull();
});

test("a closed ticket with a met resolution clock needs force because that clock can reopen", async () => {
  const s = await setup();
  await s.agent({ type: "SOLVE" });
  await advance(s.t, AUTO_CLOSE_MS + 1_000, HOUR);
  expect((await s.row()).lifecycleState.kind).toBe("closed");
  expect(await errorOf(internalRun(s.t, (ctx) => lifecycle.purge(ctx, s.id)))).toMatchObject({ code: "NOT_FINAL" });
  await internalRun(s.t, (ctx) => lifecycle.purge(ctx, s.id, { force: true }));
  expect(await s.t.run((ctx) => ctx.db.get("tickets", s.id))).toBeNull();
});
