import { codeOf } from "./test.code";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConvexError } from "convex/values";
import { defineMachine } from "../../convex/lib/machine";
import { api, internal } from "./_generated/api";
import { machines } from "./machines";
import { probeSchema } from "./timerProbe.fixture";
import { isolationSchema } from "./isolationProbe.fixture";
import { approval, ESCALATE_AFTER_MS } from "./approval/approval";
import { review } from "./approval/review";
import { payment, WINDOW_MS } from "./order/payment";
import { fulfillment } from "./order/fulfillment";
import { resolution } from "./ticket/ticket";
import { DAY, PERIOD_MS, TRIAL_MS } from "./subscription/subscription";
import { advance, created, errorOf, historyOf, initConvexTest, modules, timersOf } from "./test.setup";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function orderSetup() {
  const t = initConvexTest();
  const ana = t.withIdentity({ subject: "ana" });
  const productId = await t.run((ctx) => ctx.db.insert("products", { name: "Mug", price: 12, stock: 5 }));
  const id = await created(ana.mutation(api.order.orders.placeOrder, { lines: [{ productId, quantity: 1 }] }));
  return { t, ana, productId, id };
}

test("an ignored receiver's bug fails expiry, preserving stock, state, history and the pending timer until rearmed", async () => {
  const s = await orderSetup();
  const before = await s.t.run(async (ctx) => ({
    row: await ctx.db.get("orders", s.id),
    history: await ctx.db.query("machineHistory").collect(),
    timers: await ctx.db.query("machineTimers").collect(),
  }));
  const broken = vi.spyOn(codeOf(fulfillment).effects, "cancel").mockImplementation(async (ctx) => {
    await ctx.db.insert("notifications", { to: "operator", text: "Receiver wrote" });
    await ctx.scheduler.runAfter(0, internal.machines.pruneHistory, { before: 0 });
    throw new Error("Fulfillment cancellation bug");
  });
  await advance(s.t, WINDOW_MS + 1_000);
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toEqual(before.row);
  expect(await s.t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
  const jobs = await s.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  expect(jobs).toHaveLength(1);
  expect(jobs[0].state.kind).toBe("failed");
  expect(jobs).not.toContainEqual(expect.objectContaining({ name: "machines:pruneHistory" }));
  expect(await s.t.run((ctx) => ctx.db.query("machineHistory").collect())).toEqual(before.history);
  expect(await s.t.run((ctx) => ctx.db.query("machineTimers").collect())).toEqual(before.timers);
  expect(await s.t.mutation(internal.machines.overdueTimers, {})).toMatchObject([{ machine: "payment", event: "NEVER_PAID", jobState: "failed" }]);
  broken.mockRestore();
  await s.t.mutation(internal.machines.rearmTimer, { machine: "payment", id: s.id, event: "NEVER_PAID" });
  await advance(s.t, 1_000);
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({
    paymentState: { kind: "voided" },
    fulfillmentState: { kind: "cancelled" },
  });
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 5 });
  expect(await timersOf(s.t, "payment", s.id)).toEqual([]);
});

test("SOLVE fails when an ignored SLA receiver has a bug, undoing even the earlier successful first-response link", async () => {
  const t = initConvexTest();
  const cara = t.withIdentity({ subject: "cara" });
  const agent = t.withIdentity({ subject: "alex", roles: ["agent"] });
  const id = await created(cara.mutation(api.ticket.tickets.open, { subject: "Billing", priority: "urgent" }));
  const before = await t.run(async (ctx) => ({
    row: await ctx.db.get("tickets", id),
    history: await ctx.db.query("machineHistory").collect(),
    timers: await ctx.db.query("machineTimers").collect(),
  }));
  const broken = vi.spyOn(codeOf(resolution).effects, "meet").mockImplementation(async (ctx) => {
    await ctx.db.insert("notifications", { to: "operator", text: "SLA wrote" });
    throw new Error("SLA receiver bug");
  });
  expect(await errorOf(agent.mutation(api.ticket.tickets.agent, { ticketId: id, event: { type: "SOLVE" } }))).toContain("SLA receiver bug");
  expect(await t.run((ctx) => ctx.db.get("tickets", id))).toEqual(before.row);
  expect(await t.run((ctx) => ctx.db.query("machineTimers").collect())).toEqual(before.timers);
  expect(await t.run((ctx) => ctx.db.query("machineHistory").collect())).toEqual(before.history);
  expect(await t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
  broken.mockRestore();
  expect(await agent.mutation(api.ticket.tickets.agent, { ticketId: id, event: { type: "SOLVE" } })).toMatchObject({
    status: "done",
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

test("a rollback link still propagates a receiver bug and undoes the sender", async () => {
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

test("a failed rollback below a timer's isolated receiver leaves only the timer sender committed", async () => {
  const t = convexTest(isolationSchema, modules);
  await t.mutation(makeFunctionReference<"mutation">("isolationProbe.fixture:create"), {});
  vi.advanceTimersByTime(2_000);
  await t.finishInProgressScheduledFunctions();
  expect(await t.run((ctx) => ctx.db.query("sources").unique())).toMatchObject({ state: { kind: "done" } });
  expect(await t.run((ctx) => ctx.db.query("receivers").unique())).toMatchObject({ state: { kind: "running" } });
  expect((await t.run((ctx) => ctx.db.query("notes").collect())).map((row) => row.text)).toEqual(["source"]);
  expect(await t.run((ctx) => ctx.db.query("machineTimers").collect())).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query("machineHistory").collect())).toContainEqual(
    expect.objectContaining({ machine: "source", kind: "ignored", reasons: [expect.stringContaining("source refused it")] }),
  );
});

test("callbacks receive frozen inputs, and mutating a nested order line fails without losing stock", async () => {
  const s = await orderSetup();
  vi.spyOn(codeOf(payment).effects, "cancelFree").mockImplementation(async (_ctx, { row, state, event }) => {
    expect(Object.isFrozen(row)).toBe(true);
    expect(Object.isFrozen(row.lines)).toBe(true);
    expect(Object.isFrozen(row.lines[0])).toBe(true);
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(event)).toBe(true);
    row.lines[0].quantity++;
    return { kind: "voided", reason: "cancelled", voidedAt: Date.now() };
  });
  expect(await errorOf(s.ana.mutation(api.order.orders.cancel, { orderId: s.id }))).not.toBe("no error");
  expect(await s.t.run((ctx) => ctx.db.get("products", s.productId))).toMatchObject({ stock: 4 });
  expect(await s.t.run((ctx) => ctx.db.get("orders", s.id))).toMatchObject({ lines: [{ quantity: 1 }], paymentState: { kind: "awaiting" } });
});

test("effects have no nested mutation or query runner at runtime", async () => {
  const s = await orderSetup();
  const original = codeOf(payment).effects.cancelFree;
  vi.spyOn(codeOf(payment).effects, "cancelFree").mockImplementation(async (ctx, args) => {
    expect((ctx as unknown as { runMutation?: unknown }).runMutation).toBeUndefined();
    expect((ctx as unknown as { runQuery?: unknown }).runQuery).toBeUndefined();
    return original(ctx, args);
  });
  expect(await s.ana.mutation(api.order.orders.cancel, { orderId: s.id })).toMatchObject({ status: "done" });
});

test("inspect is null for an unrelated caller and returns no scheduled job state for an allowed caller", async () => {
  const s = await orderSetup();
  expect(await s.t.withIdentity({ subject: "stranger" }).run((ctx) => payment.inspect(ctx, s.id))).toBeNull();
  const inspection = await s.ana.run((ctx) => payment.inspect(ctx, s.id));
  expect(inspection).toMatchObject({ timers: [{ event: "NEVER_PAID" }] });
  expect(inspection!.timers[0]).not.toHaveProperty("jobState");
});

test("renewing active leaves an older customer's cancellation intention accepted without expectedState", async () => {
  const t = initConvexTest();
  const customer = t.withIdentity({ subject: "customer" });
  const id = await created(customer.mutation(api.subscription.subscriptions.subscribe, { plan: "basic" }));
  await advance(t, TRIAL_MS + 1_000, DAY);
  const seen = await t.run(async (ctx) => (await ctx.db.get("subscriptions", id))!.state);
  if (seen.kind !== "active") throw new Error("Not active");
  const periodEnd = seen.periodEnd + PERIOD_MS;
  await t.mutation(internal.subscription.subscriptions.providerEvent, {
    subscriptionId: id,
    eventId: "renew-before-cancel",
    event: { type: "RENEWED", occurredAt: Date.now(), periodStart: seen.periodEnd, periodEnd },
  });
  expect(await t.run((ctx) => ctx.db.get("subscriptions", id))).toMatchObject({ state: { kind: "active", periodEnd } });
  expect(await customer.mutation(api.subscription.subscriptions.change, { subscriptionId: id, event: { type: "CANCEL" } })).toMatchObject({
    status: "done",
    to: "canceled",
  });
  // The customer's old snapshot has different data but the same kind. v5
  // could reject it if supplied to send; no endpoint here exposed that option.
  expect(seen.periodEnd).not.toBe(periodEnd);
});

test("reassigning an escalated approval returns to pending with a fresh at deadline", async () => {
  const t = initConvexTest();
  const owner = t.withIdentity({ subject: "owner" });
  const documentId = await created(owner.mutation(api.approval.approvals.createDocument, { title: "Plan" }));
  const submitted = await owner.mutation(api.approval.approvals.submit, { documentId, approvers: ["ana"] });
  if (submitted.status !== "done") throw new Error("Not submitted");
  const id = submitted.created.approvals![0];
  await advance(t, ESCALATE_AFTER_MS + 1_000);
  expect(await t.run((ctx) => ctx.db.get("approvals", id))).toMatchObject({ state: { kind: "escalated" } });
  expect(await owner.mutation(api.approval.approvals.reassign, { approvalId: id, approverId: "ben" })).toMatchObject({
    from: "escalated",
    to: "pending",
  });
  expect(await timersOf(t, "approval", id)).toMatchObject([{ dueAt: Date.now() + ESCALATE_AFTER_MS }]);
});

test("definitions refuse self re-entry, machine payloads, empty on or transition lists and invalid after delays", () => {
  const unchecked = defineMachine as unknown as (schema: unknown, rules: unknown, code: unknown) => unknown;
  const rules = {
    name: "probe",
    table: "counters",
    events: { server: { CREATE: {}, KEEP: {} } },
    states: {
      start: { on: { CREATE: { to: "running", effect: "start" } } },
      running: { on: { KEEP: {} } },
      done: {},
    },
  };
  const code = { effects: { start: async () => ({ kind: "running", ticks: 0 }) } };
  expect(() =>
    unchecked(probeSchema, { ...rules, states: { ...rules.states, running: { on: { KEEP: { to: "running", effect: "start" } } } } }, code),
  ).toThrow("own state");
  expect(() =>
    unchecked(probeSchema, { ...rules, events: { server: { CREATE: {} }, other: { KEEP: { reason: { kind: "string" } } } } }, code),
  ).toThrow("no payload");
  expect(() => unchecked(probeSchema, { ...rules, states: { ...rules.states, done: { on: {} } } }, code)).toThrow("on: {}");
  expect(() => unchecked(probeSchema, { ...rules, states: { ...rules.states, running: { on: { KEEP: [] } } } }, code)).toThrow("empty");
  for (const after of [0, -1, Infinity, NaN])
    expect(() =>
      unchecked(probeSchema, { ...rules, states: { ...rules.states, running: { timers: { TICK: { after } }, on: { KEEP: {}, TICK: {} } } } }, code),
    ).toThrow("finite and above 0");
});

test("all operator handlers reject an unbranded caller at runtime", async () => {
  const s = await orderSetup();
  for (const call of [
    () => s.t.run((ctx) => machines.overdueTimers(ctx as never, {})),
    () => s.t.run((ctx) => machines.rearmTimer(ctx as never, { machine: "payment", id: s.id, event: "NEVER_PAID" })),
    () => s.t.run((ctx) => machines.pruneHistory(ctx as never, { before: Date.now() })),
    () => s.t.run((ctx) => machines.deliver(ctx as never, { machine: "payment", id: s.id, event: "NEVER_PAID", dueAt: Date.now() })),
  ])
    expect(await errorOf(call())).toMatchObject({ code: "INTERNAL_ONLY" });
});

test("catching a failure before a machine step writes now lets the handler commit", async () => {
  const s = await orderSetup();
  await s.t.run((ctx) => ctx.db.delete("orders", s.id));
  const caught = makeFunctionReference<"mutation", { orderId: typeof s.id }>("writes.fixture:caughtPaymentError");
  expect(await s.ana.mutation(caught, { orderId: s.id })).toEqual({ status: "caught" });
  expect(await s.t.run((ctx) => ctx.db.query("notifications").collect())).toMatchObject([{ text: "Caught cancellation failure" }]);
});

test("an effect cannot swallow a failed child's birth and commit half a review round", async () => {
  const t = initConvexTest();
  const owner = t.withIdentity({ subject: "owner" });
  const documentId = await created(owner.mutation(api.approval.approvals.createDocument, { title: "Plan" }));
  vi.spyOn(codeOf(approval).effects, "request").mockImplementationOnce(async (ctx) => {
    await ctx.db.insert("notifications", { to: "operator", text: "Child wrote" });
    throw new Error("Child start bug");
  });
  vi.spyOn(codeOf(review).effects, "submit").mockImplementation(async (_ctx, { id, create }) => {
    try {
      await create(approval, { documentId: id, round: 1, approverId: "ana" }, { type: "REQUEST" });
    } catch {
      // Deliberately broken deployed code. A later successful create satisfies
      // the declaration, so that check alone cannot save this transaction.
    }
    await create(approval, { documentId: id, round: 1, approverId: "ben" }, { type: "REQUEST" });
    return { kind: "in_review", round: 1, submittedAt: Date.now() };
  });
  expect(await errorOf(owner.mutation(api.approval.approvals.submit, { documentId, approvers: ["ana"] }))).not.toBe("no error");
  expect(await t.run((ctx) => ctx.db.get("documents", documentId))).toMatchObject({ state: { kind: "draft" } });
  expect(await t.run((ctx) => ctx.db.query("approvals").collect())).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query("notifications").collect())).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query("machineTimers").collect())).toEqual([]);
});

test("send reports the source's final state after an ignored receiver links back", async () => {
  const t = convexTest(isolationSchema, modules);
  await t.mutation(makeFunctionReference<"mutation">("isolationProbe.fixture:create"), {});
  expect(await t.mutation(makeFunctionReference<"mutation">("isolationProbe.fixture:go"), {})).toEqual({
    status: "done",
    from: "running",
    to: "done",
    created: {},
  });
  expect(await t.run((ctx) => ctx.db.query("sources").unique())).toMatchObject({ state: { kind: "done" } });
});

for (const code of ["LINK_DEPTH", "LINK_BUDGET"])
  test(`an ignored SLA receiver's ${code} fails SOLVE rather than recording an ignored delivery`, async () => {
    const t = initConvexTest();
    const cara = t.withIdentity({ subject: "cara" });
    const agent = t.withIdentity({ subject: "alex", roles: ["agent"] });
    const id = await created(cara.mutation(api.ticket.tickets.open, { subject: "Billing", priority: "urgent" }));
    const before = await t.run(async (ctx) => ({
      row: await ctx.db.get("tickets", id),
      history: await ctx.db.query("machineHistory").collect(),
      timers: await ctx.db.query("machineTimers").collect(),
    }));
    // Inject the library's structured error at the real receiver boundary.
    // The root suite covers reaching the actual depth and budget limits.
    vi.spyOn(codeOf(resolution).effects, "meet").mockRejectedValue(new ConvexError({ code, message: "Injected receiver limit" }));
    expect(await errorOf(agent.mutation(api.ticket.tickets.agent, { ticketId: id, event: { type: "SOLVE" } }))).toMatchObject({ code });
    expect(
      await t.run(async (ctx) => ({
        row: await ctx.db.get("tickets", id),
        history: await ctx.db.query("machineHistory").collect(),
        timers: await ctx.db.query("machineTimers").collect(),
      })),
    ).toEqual(before);
  });
