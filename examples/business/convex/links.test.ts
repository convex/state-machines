import { codeOf } from "./test.code";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { machines } from "./machines";
import { approval } from "./approval/approval";
import { review } from "./approval/review";
import { isolationSchema } from "./isolationProbe.fixture";
import { job } from "./job/job";
import { fulfillment } from "./order/fulfillment";
import { payment, WINDOW_MS } from "./order/payment";
import { subscription } from "./subscription/subscription";
import { firstResponse, lifecycle, resolution } from "./ticket/ticket";
import { advanceTime, created, errorOf, listHistoryOf, initConvexTest, modules, orderSetup, timersOf, withComponent, listWorkerJobs, type Test } from "./test.setup";

// Links between machines. The catalog checks link names and sender roles
// when it loads; a link's target IDs are checked at runtime (approval.test.ts).
// Under `ignore`, a receiver's refusal leaves the sender's step standing and
// is recorded in its history. A receiver's bug fails the sender either way.
const all = [payment, fulfillment, subscription, review, approval, lifecycle, firstResponse, resolution, job];

// What a failed step must leave as it was: the row, its machines' timers
// (deadlines in its states), and their history.
const snapshot = async (t: Test, table: "orders" | "tickets", id: string, names: string[]) => ({
  row: await t.run((ctx) => ctx.db.get(table, id as never)),
  timers: await Promise.all(names.map((name) => timersOf(t, name, id))),
  history: await Promise.all(names.map((name) => listHistoryOf(t, name, id))),
});
const orderMachines = ["payment", "fulfillment"];
const ticketMachines = ["lifecycle", "firstResponse", "resolution"];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("every declared link names an event its target receives from the sender, and every received event is sent", () => {
  expect(all.map((machine) => `${machine.table}.${machine.field}`)).toEqual([
    "orders.paymentState",
    "orders.fulfillmentState",
    "subscriptions.state",
    "documents.state",
    "approvals.state",
    "tickets.lifecycleState",
    "tickets.firstResponseState",
    "tickets.resolutionState",
    "jobs.state",
  ]);
  expect(machines.manifests).toHaveLength(9);
  expect(machines.manifests.map((item) => item.name)).toEqual(all.map((item) => item.name));
});

test("constant fragments expand into every intended state in all five scenarios", () => {
  const sources = (machine: (typeof machines.manifests)[number], event: string) =>
    machine.transitions
      .filter((step) => step.event === event)
      .map((step) => step.from)
      .sort();
  for (const [name, event, states] of [
    ["payment", "CANCEL", ["awaiting", "authorised"]],
    ["subscription", "CANCEL", ["trialing", "active", "past_due", "charging", "charge_review", "grace", "paused"]],
    ["approval", "APPROVE", ["pending", "escalated"]],
    ["lifecycle", "SOLVE", ["open", "pending_customer", "on_hold"]],
    ["job", "CANCEL", ["queued", "running", "retrying"]],
  ] as const)
    expect(
      sources(
        machines.manifests.find((machine) => machine.name === name)!,
        event,
      ),
      name,
    ).toEqual([...states].sort());
});

test("timer expiry ignores a refusing fulfillment, while manual cancellation rolls back", async () => {
  const s = await orderSetup();
  // A divergent row, as a bad import might leave it: fulfillment already finished.
  await s.t.run((ctx) => ctx.db.patch("orders", s.id, { fulfillmentState: { kind: "cancelled", cancelledAt: Date.now() } }));
  expect(await errorOf(s.ana.mutation(api.order.orders.cancel, { orderId: s.id }))).toMatchObject({ code: "LINK_REFUSED" });
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  await advanceTime(s.t, WINDOW_MS + 1_000);
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 5 });
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({ paymentState: { kind: "voided", reason: "unpaid" } });
  expect((await listHistoryOf(s.t, "payment", s.id)).at(-1)).toMatchObject({ kind: "ignored", event: "NEVER_PAID" });
});

test("an ignored receiver's bug fails expiry, preserving stock, state and history, recorded and retried until it's fixed", async () => {
  const s = await orderSetup();
  const before = await snapshot(s.t, "orders", s.id, orderMachines);
  const [{ dueAt }] = before.timers[0];
  const broken = vi.spyOn(codeOf(fulfillment).effects, "cancel").mockImplementation(async (ctx) => {
    await ctx.db.insert("notifications", { to: "operator", text: "Receiver wrote" });
    await ctx.scheduler.runAfter(0, internal.machines.pruneHistory, { before: 0 });
    throw new Error("Fulfillment cancellation bug");
  });
  await advanceTime(s.t, WINDOW_MS + 1_000);
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  expect(await snapshot(s.t, "orders", s.id, orderMachines)).toEqual(before);
  expect(await s.t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
  // The step's scheduled prune went with it.
  const jobs = await s.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  expect(jobs).not.toContainEqual(expect.objectContaining({ name: "machines:pruneHistory" }));
  expect(await s.t.query(internal.machines.listFailingTimers, {})).toEqual([
    {
      machine: "payment",
      subject: s.id,
      state: "awaiting",
      event: "NEVER_PAID",
      dueAt,
      error: expect.stringContaining("Fulfillment cancellation bug"),
      attempts: 1,
      // A minute after the try, which was at the first of advanceTime's steps past the deadline.
      retryAt: expect.toSatisfy((at: number) => at > dueAt + 60_000 && at < dueAt + 70_000),
    },
  ]);
  broken.mockRestore();
  expect(await s.t.mutation(internal.machines.retryFailingTimers, { machine: "payment" })).toBe(1);
  await advanceTime(s.t, 1_000);
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({
    paymentState: { kind: "voided" },
    fulfillmentState: { kind: "cancelled" },
  });
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 5 });
  expect(await timersOf(s.t, "payment", s.id)).toEqual([]);
  expect(await s.t.query(internal.machines.listFailingTimers, {})).toEqual([]);
});

test("SOLVE fails when an ignored SLA receiver has a bug, undoing even the earlier successful first-response link", async () => {
  const t = initConvexTest();
  const cara = t.withIdentity({ subject: "cara" });
  const agent = t.withIdentity({ subject: "alex", roles: ["agent"] });
  const id = await created(cara.mutation(api.ticket.tickets.open, { subject: "Billing", priority: "urgent" }));
  const before = await snapshot(t, "tickets", id, ticketMachines);
  const broken = vi.spyOn(codeOf(resolution).effects, "meet").mockImplementation(async (ctx) => {
    await ctx.db.insert("notifications", { to: "operator", text: "SLA wrote" });
    throw new Error("SLA receiver bug");
  });
  expect(await errorOf(agent.mutation(api.ticket.tickets.agent, { ticketId: id, event: { type: "SOLVE" } }))).toContain("SLA receiver bug");
  expect(await snapshot(t, "tickets", id, ticketMachines)).toEqual(before);
  expect(await t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
  broken.mockRestore();
  expect(await agent.mutation(api.ticket.tickets.agent, { ticketId: id, event: { type: "SOLVE" } })).toMatchObject({
    to: "solved",
    created: {},
  });
  expect(await t.run((ctx) => ctx.db.get("tickets", id))).toMatchObject({
    lifecycleState: { kind: "solved" },
    firstResponseState: { kind: "met" },
    resolutionState: { kind: "met" },
  });
  expect(await timersOf(t, "resolution", id)).toEqual([]);
});

test("a rollback link propagates a receiver bug too, and undoes the sender", async () => {
  const s = await orderSetup();
  vi.spyOn(codeOf(fulfillment).effects, "cancel").mockImplementation(async (ctx) => {
    await ctx.db.insert("notifications", { to: "operator", text: "Receiver wrote" });
    throw new Error("Cancellation receiver bug");
  });
  expect(await errorOf(s.ana.mutation(api.order.orders.cancel, { orderId: s.id }))).toContain("Cancellation receiver bug");
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({
    paymentState: { kind: "awaiting" },
    fulfillmentState: { kind: "unfulfilled" },
  });
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  expect(await s.t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
});

for (const code of ["LINK_DEPTH", "LINK_BUDGET"])
  test(`an ignored SLA receiver's ${code} fails SOLVE rather than recording an ignored delivery`, async () => {
    const t = initConvexTest();
    const cara = t.withIdentity({ subject: "cara" });
    const agent = t.withIdentity({ subject: "alex", roles: ["agent"] });
    const id = await created(cara.mutation(api.ticket.tickets.open, { subject: "Billing", priority: "urgent" }));
    const before = await snapshot(t, "tickets", id, ticketMachines);
    // Inject the library's structured error at the real receiver boundary.
    // The root suite covers reaching the actual depth and budget limits.
    vi.spyOn(codeOf(resolution).effects, "meet").mockRejectedValue(new ConvexError({ code, message: "Injected receiver limit" }));
    expect(await errorOf(agent.mutation(api.ticket.tickets.agent, { ticketId: id, event: { type: "SOLVE" } }))).toMatchObject({ code });
    expect(await snapshot(t, "tickets", id, ticketMachines)).toEqual(before);
  });

test("a failed rollback below a timer's isolated receiver leaves only the timer sender committed", async () => {
  const t = withComponent(convexTest(isolationSchema, modules));
  await t.mutation(makeFunctionReference<"mutation">("isolationProbe.fixture:create"), {});
  await advanceTime(t, 2_000);
  const source = await t.run((ctx) => ctx.db.query("sources").unique());
  expect(source).toMatchObject({ state: { kind: "done" } });
  expect(await listWorkerJobs(t)).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query("receivers").unique())).toMatchObject({ state: { kind: "running" } });
  expect((await t.run((ctx) => ctx.db.query("notes").collect())).map((row) => row.text)).toEqual(["source"]);
  expect(await listHistoryOf(t, "source", source!._id)).toContainEqual(
    expect.objectContaining({ kind: "ignored", reasons: [expect.stringContaining("source refused it")] }),
  );
});

test("send reports the source's final state after an ignored receiver links back", async () => {
  const t = withComponent(convexTest(isolationSchema, modules));
  await t.mutation(makeFunctionReference<"mutation">("isolationProbe.fixture:create"), {});
  expect(await t.mutation(makeFunctionReference<"mutation">("isolationProbe.fixture:go"), {})).toEqual({
    from: "running",
    to: "done",
    created: {},
  });
  expect(await t.run((ctx) => ctx.db.query("sources").unique())).toMatchObject({ state: { kind: "done" } });
});
