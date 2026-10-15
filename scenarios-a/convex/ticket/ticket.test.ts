import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, errorOf, historyOf, initConvexTest, timersOf } from "../test.setup";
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
  const id = await cara.mutation(api.ticket.tickets.open, { subject: "Can't log in", priority });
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
      sent: [
        { machine: "firstResponse", event: "RESPONDED", status: "done", to: "met" },
        { machine: "resolution", event: "PAUSE", status: "done", to: "paused" },
      ],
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
      sent: [
        { machine: "firstResponse", event: "RESPONDED", status: "rejected", reasons: ["Met is final. Nothing more can happen."] },
        { machine: "resolution", event: "SOLVED", status: "done", to: "met" },
      ],
    });
    expect((await s.row()).resolutionState).toEqual({ kind: "met", remainingMs: 2.5 * HOUR });
    await advance(s.t, AUTO_CLOSE_MS + 60_000, 60 * 60_000);
    expect((await s.row()).lifecycleState).toEqual({ kind: "closed", closedAt: expect.any(Number) });
  });

  test("no reply in time breaches the first response; later replies are refused, and only the reply's result says so", async () => {
    const s = await setup("normal");
    await advance(s.t, 8 * HOUR + 60_000, 60_000);
    expect((await s.row()).firstResponseState).toEqual({ kind: "breached", breachedAt: expect.any(Number) });
    expect(await s.agent({ type: "AGENT_REPLY" })).toMatchObject({
      status: "done",
      from: "open",
      to: "open",
      sent: [
        { machine: "firstResponse", event: "RESPONDED", status: "rejected", reasons: ["Breached is final. Nothing more can happen."] },
      ],
    });
    // The clocks keep no history, so the refusal is recorded nowhere.
    expect(await historyOf(s.t, "firstResponse", s.id)).toEqual([]);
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
      sent: [{ machine: "resolution", event: "REOPENED", status: "done", to: "running" }],
    });
    expect((await s.row()).resolutionState).toEqual({ kind: "running", dueAt: Date.now() + 3 * HOUR + 60_000 });
    // Past the first auto-close, and past the time that was left.
    await advance(s.t, 5 * DAY, 60 * 60_000);
    expect(await s.row()).toMatchObject({ lifecycleState: { kind: "open" }, resolutionState: { kind: "breached" } });
  });
});

describe("the edges", () => {
  test("a ticket's create needs both clocks, in a start state: one that isn't is refused, and nothing is written", async () => {
    const s = await setup();
    const base = { customerId: "cara", subject: "Billing", priority: "normal", lifecycleState: { kind: "open" } } as const;
    // A sibling's start state is checked at runtime only (types.check.ts).
    expect(
      await errorOf(
        s.t.run((ctx) =>
          lifecycle.create(ctx, {
            ...base,
            firstResponseState: { kind: "due", dueAt: Date.now() + HOUR },
            resolutionState: { kind: "met", remainingMs: HOUR },
          }),
        ),
      ),
    ).toMatchObject({ code: "NOT_A_START", message: `A resolution can't start in "met". It starts in running.` });
    expect(await errorOf(s.t.run((ctx) => lifecycle.create(ctx, base as never)))).toMatchObject({ code: "NOT_A_START" });
    expect(await s.t.run((ctx) => ctx.db.query("tickets").collect())).toHaveLength(1);
  });

  test("a customer's reply while open or on hold stays put: one group transition, overridden while waiting on them", async () => {
    const s = await setup();
    expect(await s.reply()).toMatchObject({ status: "done", from: "open", to: "open", sent: [] });
    await s.agent({ type: "HOLD", reason: "Waiting on the vendor" });
    expect(await s.reply()).toMatchObject({ status: "done", from: "on_hold", to: "on_hold" });
    expect((await s.row()).lifecycleState).toEqual({ kind: "on_hold", reason: "Waiting on the vendor" });
  });

  test("only agents work a ticket, and only its customer replies", async () => {
    const s = await setup();
    expect(await errorOf(s.cara.mutation(api.ticket.tickets.agent, { ticketId: s.id, event: { type: "SOLVE" } }))).toMatchObject({
      code: "FORBIDDEN",
    });
    const dave = s.t.withIdentity({ subject: "dave" });
    expect(await errorOf(dave.mutation(api.ticket.tickets.customerReply, { ticketId: s.id }))).toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
