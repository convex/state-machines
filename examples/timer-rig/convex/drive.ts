/* eslint-disable no-restricted-imports, machines/no-direct-state-writes -- the raw seed, "migration" and defuse write machine state with the raw db on purpose: that's what they test. */
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalMutation as rawInternalMutation,
  query,
} from "./_generated/server";
import { mutation } from "./functions";
import { order, relay } from "./order";

// Functions to drive the shop from `npx convex run` and scripts/, and read
// back when each timer fired against its deadline. Local runs only.

type Db = {
  get(id: Id<"orders">): Promise<{ state: Record<string, unknown> } | null>;
  insert(
    table: "deadlines",
    doc: { order: string; event: string; dueAt: number },
  ): Promise<unknown>;
};
const TIMED: Record<string, { at: string; event: string }> = {
  waiting: { at: "startBy", event: "NOBODY_STARTED" },
  brewing: { at: "brewedBy", event: "BREWED" },
  ready: { at: "collectBy", event: "NOT_COLLECTED" },
};
// The deadline a step just set, as it was set, for lateness.
async function note(db: Db, id: Id<"orders">) {
  const state = (await db.get(id))!.state;
  const timed = TIMED[state.kind as string];
  if (!timed || typeof state[timed.at] !== "number") return undefined;
  await db.insert("deadlines", {
    order: id,
    event: timed.event,
    dueAt: state[timed.at] as number,
  });
  return state[timed.at] as number;
}
export const place = mutation({
  args: { customer: v.string() },
  handler: async (ctx, { customer }) => {
    const { id } = await order.create(ctx, { customer }, { type: "PLACE" });
    await note(ctx.db as unknown as Db, id);
    return id;
  },
});

// One order, and its deadline, so a script can place the next one just as this one fires.
export const placeTimed = mutation({
  args: { customer: v.string() },
  handler: async (ctx, { customer }) => {
    const { id } = await order.create(ctx, { customer }, { type: "PLACE" });
    return { id, dueAt: (await note(ctx.db as unknown as Db, id))! };
  },
});

// N orders in one mutation: one Date.now(), so all due at the same instant.
export const placeMany = mutation({
  args: { prefix: v.string(), count: v.number() },
  handler: async (ctx, { prefix, count }) => {
    const ids: Id<"orders">[] = [];
    for (let index = 0; index < count; index++) {
      const { id } = await order.create(
        ctx,
        { customer: `${prefix}${index}` },
        { type: "PLACE" },
      );
      await note(ctx.db as unknown as Db, id);
      ids.push(id);
    }
    return { count: ids.length, dueAt: Date.now() + 10_000 };
  },
});

export const start = mutation({
  args: { id: v.id("orders"), barista: v.optional(v.string()) },
  handler: async (ctx, { id, barista = "sam" }) => {
    const result = await order.send(ctx, id, { type: "START", barista });
    await note(ctx.db as unknown as Db, id);
    return result;
  },
});
export const addShot = mutation({
  args: { id: v.id("orders") },
  handler: async (ctx, { id }) =>
    await order.send(ctx, id, { type: "ADD_SHOT" }),
});
export const collect = mutation({
  args: { id: v.id("orders") },
  handler: async (ctx, { id }) =>
    await order.send(ctx, id, { type: "COLLECT" }),
});

// A four-shot order, started: if the frother is broken, its BREWED delivery throws.
export const fourShots = mutation({
  args: { customer: v.string() },
  handler: async (ctx, { customer }) => {
    const { id } = await order.create(ctx, { customer }, { type: "PLACE" });
    for (let shot = 1; shot < 4; shot++)
      await order.send(ctx, id, { type: "ADD_SHOT" });
    await order.send(ctx, id, { type: "START", barista: "sam" });
    await note(ctx.db as unknown as Db, id);
    return id;
  },
});

// Every order in a timed state, its deadline as it stands now (for one set by the loop's own delivery).
export const noteDeadlines = rawInternalMutation({
  args: { prefix: v.string() },
  handler: async (ctx, { prefix }) => {
    let noted = 0;
    for (const row of await ctx.db
      .query("orders")
      .withIndex("by_customer", (q) =>
        q.gte("customer", prefix).lt("customer", `${prefix}\uffff`),
      )
      .collect()) {
      const timed = TIMED[row.state.kind];
      const dueAt = timed && (row.state as Record<string, unknown>)[timed.at];
      if (typeof dueAt !== "number") continue;
      const known = (
        await ctx.db
          .query("deadlines")
          .withIndex("by_order", (q) => q.eq("order", row._id))
          .collect()
      ).some((item) => item.event === timed.event && item.dueAt === dueAt);
      if (known) continue;
      await ctx.db.insert("deadlines", {
        order: row._id,
        event: timed.event,
        dueAt,
      });
      noted++;
    }
    return noted;
  },
});

export const setBug = rawInternalMutation({
  args: { name: v.string(), broken: v.boolean() },
  handler: async (ctx, { name, broken }) => {
    const bug = (await ctx.db.query("bugs").collect()).find(
      (row) => row.name === name,
    );
    if (bug) await ctx.db.patch("bugs", bug._id, { broken });
    else await ctx.db.insert("bugs", { name, broken });
  },
});

// Raw seed: `brewing` rows with no deadline, as they'd sit before the timer existed. No library call.
export const seedBrewing = rawInternalMutation({
  args: { prefix: v.string(), count: v.number() },
  handler: async (ctx, { prefix, count }) => {
    for (let index = 0; index < count; index++)
      await ctx.db.insert("orders", {
        customer: `${prefix}${index}`,
        state: { kind: "brewing", shots: 1, barista: "sam" } as never,
      });
    return count;
  },
});

// Raw "migration": writes deadlines onto those rows with no library call, then wakes the
// loop with wakeTimerLoop, which `wake: false` leaves out. The first `past` in the past, then
// alternately +30 s and +75 s.
export const migrate = rawInternalMutation({
  args: { prefix: v.string(), past: v.number(), wake: v.optional(v.boolean()) },
  handler: async (ctx, { prefix, past, wake = true }) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("orders")
      .withIndex("by_customer", (q) =>
        q.gte("customer", prefix).lt("customer", `${prefix}\uffff`),
      )
      .collect();
    const written: { id: string; dueAt: number }[] = [];
    for (const [index, row] of rows.entries()) {
      // Seeded without one, so the type (which requires it) can't see this row's state as it is.
      const state = row.state as { kind: string; brewedBy?: number };
      if (state.kind !== "brewing" || state.brewedBy !== undefined) continue;
      const dueAt =
        index < past ? now - 5_000 : index % 2 ? now + 75_000 : now + 30_000;
      await ctx.db.patch("orders", row._id, {
        state: { ...row.state, brewedBy: dueAt } as never,
      });
      await ctx.db.insert("deadlines", {
        order: row._id,
        event: "BREWED",
        dueAt,
      });
      written.push({ id: row._id, dueAt });
    }
    if (wake) await ctx.runMutation(internal.machines.wakeTimerLoop, {});
    return { now, written };
  },
});

// Each order under a prefix: its state, its timer facts against their deadlines (lateness, ms), a page at a time.
export const results = query({
  args: {
    prefix: v.string(),
    cursor: v.union(v.string(), v.null()),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, { prefix, cursor, numItems = 100 }) => {
    const page = await ctx.db
      .query("orders")
      .withIndex("by_customer", (q) =>
        q.gte("customer", prefix).lt("customer", `${prefix}\uffff`),
      )
      .paginate({ cursor, numItems });
    const orders = [];
    for (const row of page.page) {
      const history = await ctx.runQuery(components.stateMachines.lib.list, {
        machine: "order",
        subject: row._id,
        paginationOpts: { numItems: 20, cursor: null },
      });
      const dues = await ctx.db
        .query("deadlines")
        .withIndex("by_order", (q) => q.eq("order", row._id))
        .collect();
      const fired = history.page
        .filter((fact) => fact.by === "timer")
        .map((fact) => {
          const due = dues
            .filter(
              (item) => item.event === fact.event && item.dueAt <= fact.at,
            )
            .sort((a, b) => b.dueAt - a.dueAt)[0];
          return {
            event: fact.event,
            kind: fact.kind,
            to: fact.to,
            at: fact.at,
            dueAt: due?.dueAt ?? null,
            lateMs: due ? fact.at - due.dueAt : null,
          };
        });
      orders.push({
        id: row._id,
        customer: row.customer,
        created: row._creationTime,
        state: row.state,
        fired,
        facts: history.page.map(
          (fact) => `${fact.event}>${fact.to}@${fact.at}/${fact.by}`,
        ),
      });
    }
    return { orders, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const failures = query({
  args: {},
  handler: async (ctx) =>
    (
      await ctx.runQuery(components.stateMachines.lib.failingTimers, {
        paginationOpts: { numItems: 1000, cursor: null },
      })
    ).page,
});

// A chain of relays, the first armed, `hops` more each sending HOP on to the next, the last arming itself.
export const relayChain = mutation({
  args: { name: v.string(), hops: v.number() },
  handler: async (ctx, { name, hops }) => {
    let next: Id<"relays"> | undefined;
    const ids: Id<"relays">[] = [];
    for (let index = hops; index >= 1; index--) {
      const made = await relay.create(
        ctx,
        { name: `${name}-${index}`, ...(next ? { next } : {}) },
        { type: "JOIN" },
      );
      next = made.id;
      ids.unshift(next);
    }
    const head = await relay.create(
      ctx,
      { name: `${name}-0`, ...(next ? { next } : {}) },
      { type: "ARM" },
    );
    return [head.id, ...ids];
  },
});

// A caller's PUSH to a chain's armed head: the chain runs from a caller's mutation, not the loop.
export const pushRelays = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const head = (await ctx.db.query("relays").collect()).find(
      (row) => row.name === `${name}-0`,
    );
    if (!head) throw new Error(`No relay ${name}-0`);
    return await relay.send(ctx, head._id, { type: "PUSH" });
  },
});

export const relays = query({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const rows = (await ctx.db.query("relays").collect()).filter((row) =>
      row.name.startsWith(`${name}-`),
    );
    return await Promise.all(
      rows.map(async (row) => ({
        name: row.name,
        state: row.state,
        history: (
          await ctx.runQuery(components.stateMachines.lib.list, {
            machine: "relay",
            subject: row._id,
            paginationOpts: { numItems: 20, cursor: null },
          })
        ).page.map(
          (fact) =>
            `${fact.kind} ${fact.event}>${fact.to}@${fact.at}/${fact.by}${fact.reasons.length ? ` ${fact.reasons.join(" ")}` : ""}`,
        ),
      })),
    );
  },
});

// Raw: puts a chain's armed relay in `fired`, no library call, so a failing timer (one too many hops) stops being due.
export const defuseRelays = rawInternalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    let defused = 0;
    for (const row of await ctx.db.query("relays").collect())
      if (row.name.startsWith(`${name}-`) && row.state.kind === "armed") {
        await ctx.db.patch("relays", row._id, { state: { kind: "fired" } });
        defused++;
      }
    return defused;
  },
});
