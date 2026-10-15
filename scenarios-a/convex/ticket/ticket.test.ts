import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, errorOf, initConvexTest } from "../test.setup";
import { AUTO_CLOSE_MS, DAY, HOUR, ticket } from "./ticket";

// Scenario 4: a support ticket, with three machines on one row: the
// lifecycle, and two SLA clocks it tells with declared links. On fake time.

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
  const agent = (event: AgentEvent, ticketId: Id<"tickets"> = id) =>
    sam.mutation(api.ticket.tickets.agent, { ticketId, event });
  const reply = () => cara.mutation(api.ticket.tickets.customerReply, { ticketId: id });
  return { t, cara, sam, id, row, agent, reply };
}

describe("the clocks", () => {
  test("first response met; the resolution clock stops while waiting on the customer, then solved and closed", async () => {
    const s = await setup("urgent");
    const openedAt = Date.now();
    expect(await s.row()).toMatchObject({
      lifecycle: { status: "open" },
      firstResponse: { status: "due", dueAt: openedAt + HOUR, timer: { dueAt: openedAt + HOUR } },
      resolution: { status: "running", dueAt: openedAt + 4 * HOUR, timer: { dueAt: openedAt + 4 * HOUR } },
    });

    await advance(s.t, 30 * 60_000);
    // One step, three machines: the lifecycle tells both clocks.
    expect(await s.agent({ type: "ASK_CUSTOMER" })).toMatchObject({
      from: "open",
      to: "pending_customer",
      sent: [
        { machine: "firstResponse", event: "RESPONDED", to: "met" },
        { machine: "resolution", event: "PAUSE", to: "paused" },
      ],
    });
    expect((await s.row()).resolution).toEqual({ status: "paused", remainingMs: 3.5 * HOUR });

    // Two days with the customer, well past 4 hours: nothing breaches.
    await advance(s.t, 2 * DAY, 60_000);
    expect((await s.row()).resolution.status).toBe("paused");
    await s.reply();
    const resumedAt = Date.now();
    expect((await s.row()).resolution).toMatchObject({
      status: "running",
      dueAt: resumedAt + 3.5 * HOUR,
      timer: { dueAt: resumedAt + 3.5 * HOUR },
    });

    await advance(s.t, HOUR, 60_000);
    expect(await s.agent({ type: "SOLVE" })).toMatchObject({
      to: "solved",
      sent: [
        { machine: "firstResponse", event: "RESPONDED", to: "met" },
        { machine: "resolution", event: "SOLVED", to: "met" },
      ],
    });
    expect((await s.row()).resolution).toEqual({ status: "met", remainingMs: 2.5 * HOUR });
    await advance(s.t, AUTO_CLOSE_MS + 60_000, 60 * 60_000);
    expect((await s.row()).lifecycle).toEqual({ status: "closed", closedAt: expect.any(Number) });
  });

  test("no reply in time breaches the first response; later replies are absorbed, not refused", async () => {
    const s = await setup("normal");
    await advance(s.t, 8 * HOUR + 60_000, 60_000);
    expect((await s.row()).firstResponse).toEqual({ status: "breached", breachedAt: expect.any(Number) });
    expect(await s.agent({ type: "AGENT_REPLY" })).toMatchObject({
      from: "open",
      to: "open",
      sent: [{ machine: "firstResponse", event: "RESPONDED", to: "breached" }],
    });
  });

  test("a breached resolution clock stays breached through a pause, a reply and the solve", async () => {
    const s = await setup("urgent");
    await s.agent({ type: "AGENT_REPLY" });
    await advance(s.t, 4 * HOUR + 60_000, 60_000);
    expect((await s.row()).resolution).toMatchObject({ status: "breached" });
    for (const send of [() => s.agent({ type: "ASK_CUSTOMER" }), s.reply, () => s.agent({ type: "SOLVE" })])
      expect((await send()).status).toBe("transitioned");
    expect(await s.row()).toMatchObject({
      lifecycle: { status: "solved" },
      firstResponse: { status: "met" },
      resolution: { status: "breached" },
    });
  });

  test("a customer reply within 7 days reopens it with the time that was left, and the auto-close is off", async () => {
    const s = await setup("urgent");
    await advance(s.t, 59 * 60_000);
    await s.agent({ type: "SOLVE" });
    expect((await s.row()).resolution).toEqual({ status: "met", remainingMs: 3 * HOUR + 60_000 });

    await advance(s.t, 3 * DAY, 60 * 60_000);
    expect(await s.reply()).toMatchObject({
      from: "solved",
      to: "open",
      sent: [{ machine: "resolution", event: "REOPENED", to: "running" }],
    });
    expect((await s.row()).resolution).toMatchObject({ status: "running", dueAt: Date.now() + 3 * HOUR + 60_000 });
    // Past the first auto-close, and past the time that was left.
    await advance(s.t, 5 * DAY, 60 * 60_000);
    expect(await s.row()).toMatchObject({ lifecycle: { status: "open" }, resolution: { status: "breached" } });
  });
});

describe("the edges", () => {
  test("a ticket whose clocks were never started: its first reply throws LINK_REJECTED and changes nothing", async () => {
    const s = await setup();
    // create() alone, as a new endpoint (or a seed script) might do it.
    const bare = await s.t.run((ctx) =>
      ticket.create(ctx, { customerId: "cara", subject: "Billing", priority: "normal" }),
    );
    expect(await errorOf(s.agent({ type: "AGENT_REPLY" }, bare))).toMatchObject({
      code: "LINK_REJECTED",
      message: expect.stringContaining("firstResponse, which refused it"),
    });
    expect(await s.t.run(async (ctx) => (await ctx.db.get("tickets", bare))!)).toMatchObject({
      lifecycleRev: 0,
      firstResponse: { status: "not_started" },
    });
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
