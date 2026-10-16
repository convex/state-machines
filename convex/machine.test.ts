import { defineSchema, defineTable } from "convex/server";
import { ConvexError, v, type GenericId } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { color, guest, HEARTBEAT_MS, job, machines, MAX_RUN_MS, ping, poll, power, room, TICK_MS, vault } from "./fixtures/machines.fixture";
import schema from "./fixtures/schema.fixture";
import { defineMachine, defineMachines, machineTables } from "./lib/machine";
import { duration, linkedDiagram, stateDiagram } from "./lib/mermaid";
import { advance, asInternal, initFixtureTest } from "./test.setup";

// The library's features, on the fixture machines (fixtures/machines.fixture.ts).

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (caught) {
    return caught instanceof ConvexError ? (caught.data as { code: string }).code : String(caught);
  }
}
const thrown = (run: () => unknown) => {
  try {
    run();
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

type T = ReturnType<typeof initFixtureTest>;
type Ctx = Parameters<Parameters<T["run"]>[0]>[0];
const internal = (ctx: Ctx) => asInternal(machines, ctx);
const MIA = { subject: "mia" };
const jobState = (t: T, id: GenericId<"jobs">) => t.run(async (ctx) => (await ctx.db.get("jobs", id))!.state);
const history = (t: T, machine: string, subject: string) =>
  t.run((ctx) => ctx.db.query("machineHistory").withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject)).collect());
const timers = (t: T, machine: string, subject: string) =>
  t.run((ctx) => ctx.db.query("machineTimers").withIndex("by_subject", (q) => q.eq("subject", subject).eq("machine", machine)).collect());
async function created<R>(result: Promise<R>) {
  const done = (await result) as { status: string; id?: unknown };
  if (done.status !== "done") throw new Error(`Not created: ${JSON.stringify(done)}`);
  return done.id as R extends { id: infer Id } ? Id : never;
}
const startJob = async (t: T) => {
  const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
  await t.run((ctx) => job.send(internal(ctx), id, { type: "START" }));
  return id;
};
// A tiny schema and machine, for the definition checks.
const tiny = defineSchema({
  ...machineTables,
  things: defineTable({ state: v.union(v.object({ kind: v.literal("here") }), v.object({ kind: v.literal("gone") })) }),
});
const defineThing = (rules: object, code: object = { callers: { anyone: () => true } }) =>
  thrown(() =>
    defineMachine(tiny, { name: "thing", table: "things", callers: { anyone: "" }, events: { anyone: { MAKE: {} } }, ...rules } as never, code as never),
  );

describe("a row is born by an event", () => {
  test("a guarded start picks the first state and its data, and arms that state's timers", async () => {
    const t = initFixtureTest();
    const asMia = t.withIdentity(MIA);
    const retryAt = Date.now() + 5_000;
    const later = await created(asMia.run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT", retryAt })));
    const now = await created(asMia.run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect(await jobState(t, later)).toEqual({ kind: "waiting", attempt: 0, retryAt });
    expect(await jobState(t, now)).toEqual({ kind: "queued" });
    await advance(t, 4_900);
    expect((await jobState(t, later)).kind).toBe("waiting");
    await advance(t, 200);
    expect(await jobState(t, later)).toMatchObject({ kind: "running", attempt: 1 });
    expect((await history(t, "job", later)).map(({ kind, event, from, to, by }) => [kind, event, from, to, by])).toEqual([
      ["step", "SUBMIT", "start", "waiting", "owner"],
      ["step", "RETRY", "waiting", "running", "timer"],
    ]);
  });

  test("the role's check runs on create, with the fields the row would have, and internal code doesn't skip it", async () => {
    const t = initFixtureTest();
    const refused = { status: "rejected", code: "not_allowed", reasons: ["Only the job's owner can do that."] };
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" }))).toEqual(refused);
    // Internal code has no identity, so it isn't Mia: it can't act as her (v4's createServer could).
    expect(await t.run((ctx) => job.create(internal(ctx), { owner: "mia" }, { type: "SUBMIT" }))).toEqual(refused);
    expect(await t.run((ctx) => ctx.db.query("jobs").collect())).toEqual([]);
  });

  test("two machines on one row are born by the same event, and each steps on its own field", async () => {
    const t = initFixtureTest();
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Desk lamp" }, { type: "INSTALL" })));
    const row = () => t.run(async (ctx) => (await ctx.db.get("lamps", lamp))!);
    expect(await row()).toMatchObject({ powerState: { kind: "off" }, colorState: { kind: "white" } });
    await t.run((ctx) => power.send(ctx, lamp, { type: "TURN_ON" }));
    await t.run((ctx) => color.send(ctx, lamp, { type: "PAINT", hue: 30 }));
    expect(await row()).toMatchObject({ powerState: { kind: "on", since: expect.any(Number) }, colorState: { kind: "colored", hue: 30 } });
    await t.run((ctx) => color.send(ctx, lamp, { type: "RESET" }));
    expect(await row()).toMatchObject({ powerState: { kind: "on" }, colorState: { kind: "white" } });
    // Each machine's birth is in its own history, once.
    expect((await history(t, "power", lamp)).map(({ event, from, to }) => [event, from, to])).toEqual([["INSTALL", "start", "off"], ["TURN_ON", "off", "on"]]);
  });

  test("a start can't send or create (Astra's duplicate timers on a two-machine birth, Muse's clobbered creator)", () => {
    // v4 let a start send: on a two-machine row, one machine's start link
    // stepped its sibling before the sibling's timers began; and a child's
    // start link back to its creator ran a step the creator then overwrote.
    const start = (transition: object) => ({ states: { start: { on: { MAKE: { to: "here", ...transition } } }, here: { on: { DROP: { to: "gone" } } }, gone: {} } });
    const events = { events: { anyone: { MAKE: {}, DROP: {} }, thing: { PING: {} } } };
    expect(defineThing({ ...start({ sends: [{ machine: "thing", event: "PING", onRefused: "ignore" }] }), ...events })).toContain(
      `"start" on MAKE can't send: its row may be born inside its creator's step.`,
    );
    expect(defineThing({ ...start({ effect: "make", creates: { machine: "thing", event: "MAKE" } }), ...events })).toContain(`"start" on MAKE can't create`);
  });
});

describe("timers", () => {
  test("a due time in the state's data: each heartbeat moves it, and it fires when they stop", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let beat = 0; beat < 3; beat++) {
      await advance(t, HEARTBEAT_MS - 2_000);
      await t.run((ctx) => job.send(internal(ctx), id, { type: "HEARTBEAT", note: `beat ${beat}` }));
    }
    expect((await jobState(t, id)).kind).toBe("running");
    await advance(t, HEARTBEAT_MS + 100);
    // STALLED fired, and its guarded choice backed off: attempt 1 waits 4 seconds.
    expect(await jobState(t, id)).toMatchObject({ kind: "waiting", attempt: 1 });
  });

  test("two timers in one state: the fixed one fires even while heartbeats hold the other off", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let elapsed = 0; elapsed < MAX_RUN_MS; elapsed += 5_000) {
      await t.run((ctx) => job.send(internal(ctx), id, { type: "HEARTBEAT", note: "busy" }));
      await advance(t, 5_000);
    }
    expect(await jobState(t, id)).toEqual({ kind: "failed", attempt: 1, reason: "TOO_LONG" });
    // Leaving `running` cancelled STALLED with it: nothing is pending.
    expect(await timers(t, "job", id)).toEqual([]);
  });

  test("a timer chooses through guards, and the backoff grows from the data", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let hop = 0; hop < 7 && (await jobState(t, id)).kind !== "failed"; hop++) await advance(t, 20_000);
    // Stalled, waits 4 s; runs again, stalls, waits 16 s; third stall fails: no retries left.
    expect(await jobState(t, id)).toEqual({ kind: "failed", attempt: 3, reason: "STALLED" });
  });

  test("a timer whose step stays put fires again from now; one its guard refuses is spent and recorded (Fable's repro)", async () => {
    // v4 fired a stay-put timer once and silently forgot it.
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 3 })));
    const state = () => t.run(async (ctx) => (await ctx.db.get("polls", id))!.state);
    await advance(t, TICK_MS * 2 + 100);
    expect(await state()).toEqual({ kind: "watching", ticks: 2, stopAt: 3 });
    expect(await timers(t, "poll", id)).toEqual([expect.objectContaining({ event: "TICK", dueAt: Date.now() - 100 + TICK_MS })]);
    await advance(t, TICK_MS * 3);
    // The third tick, then the fourth: its guard refused it, so it's spent.
    expect(await state()).toEqual({ kind: "watching", ticks: 3, stopAt: 3 });
    expect(await timers(t, "poll", id)).toEqual([]);
    // `history: false`: no row per step, but the refusal is a diagnostic, and always recorded.
    expect((await history(t, "poll", id)).map(({ kind, event, from, to, by, reasons }) => [kind, event, from, to, by, reasons])).toEqual([
      ["refused", "TICK", "watching", "watching", "timer", ["It has ticked enough."]],
    ]);
  });

  test("a re-entry (`to` its own state) restarts its `after` timers; staying put keeps them", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => poll.create(ctx, {}, { type: "WATCH", stopAt: 100 })));
    const ticks = () => t.run(async (ctx) => ((await ctx.db.get("polls", id))!.state as { ticks: number }).ticks);
    await advance(t, TICK_MS * 0.6);
    await t.run((ctx) => poll.send(ctx, id, { type: "RESTART" }));
    await advance(t, TICK_MS * 0.6);
    // Without the restart it would have ticked at 1.0.
    expect(await ticks()).toBe(0);
    await advance(t, TICK_MS * 0.5);
    expect(await ticks()).toBe(1);
  });

  test("inspect shows the pending timers with their job's state, and this caller's events, not start-only ones", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const inspection = await t.withIdentity(MIA).run((ctx) => job.inspect(ctx, id));
    // SUBMIT only starts a job, so a job that exists doesn't list it.
    expect(inspection).toMatchObject({ kind: "running", events: [{ event: "CANCEL", allowed: false, code: "not_accepted" }] });
    expect(inspection!.timers.map((timer) => [timer.event, timer.dueAt - Date.now(), timer.jobState])).toEqual(
      expect.arrayContaining([
        ["STALLED", HEARTBEAT_MS, "pending"],
        ["TOO_LONG", MAX_RUN_MS, "pending"],
      ]),
    );
    // Someone else's job: none of its events are theirs to send.
    expect((await t.withIdentity({ subject: "sam" }).run((ctx) => job.inspect(ctx, id)))!.events).toEqual([]);
  });
});

describe("effects return the whole next state", () => {
  test("staying put returns the whole state; a partial, the wrong kind or an extra field is WRONG_STATE", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const before = await jobState(t, id);
    const beat = (note: string) => t.run((ctx) => job.send(internal(ctx), id, { type: "HEARTBEAT", note }));
    await beat("half way");
    expect(await jobState(t, id)).toEqual({ ...before, note: "half way" });
    const effects = job.implementation.effects;
    vi.spyOn(effects, "beat").mockImplementationOnce(async (_ctx, { event }) => ({ note: event.note }) as never);
    expect(await codeOf(beat("partial"))).toBe("WRONG_STATE");
    vi.spyOn(effects, "beat").mockImplementationOnce(async (_ctx, { state }) => ({ kind: "done", attempt: state.attempt }) as never);
    expect(await codeOf(beat("wrong kind"))).toBe("WRONG_STATE");
    vi.spyOn(effects, "beat").mockImplementationOnce(async (_ctx, { state }) => ({ ...state, reason: "extra" }) as never);
    expect(await codeOf(beat("extra field"))).toBe("WRONG_STATE");
    expect(await jobState(t, id)).toEqual({ ...before, note: "half way" });
  });

  test("the code behind a machine can't be swapped out: `implementation` is read-only", () => {
    expect(thrown(() => ((job as { implementation: unknown }).implementation = {}))).toContain("read only");
  });
});

describe("who may send what", () => {
  test("a role's events need its check, `server` events the internal ctx, and machines' and timers' events can't be sent", async () => {
    const t = initFixtureTest();
    const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect(await codeOf(t.run((ctx) => job.send(ctx, id, { type: "START" } as never)))).toBe("INTERNAL_ONLY");
    expect(await codeOf(t.run((ctx) => job.send(internal(ctx), id, { type: "STALLED" } as never)))).toBe("INVALID_EVENT");
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.send(ctx, id, { type: "CANCEL" }))).toMatchObject({ status: "rejected", code: "not_allowed" });
    // Internal code runs the role's check too: it isn't Mia.
    expect(await t.run((ctx) => job.send(internal(ctx), id, { type: "CANCEL" }))).toMatchObject({ status: "rejected", code: "not_allowed" });
    expect(await t.withIdentity(MIA).run((ctx) => job.send(ctx, id, { type: "CANCEL" }))).toMatchObject({ status: "done", to: "failed" });
    expect((await history(t, "job", id)).at(-1)).toMatchObject({ event: "CANCEL", by: "owner" });
  });

  test("expectedState compares Convex values: bytes, bigints and NaN", async () => {
    const t = initFixtureTest();
    const key = new Uint8Array([1, 2, 3]).buffer;
    const state = { kind: "locked" as const, key, version: 1n as bigint, weight: NaN };
    const id = await created(t.run((ctx) => vault.create(ctx, {}, { type: "CREATE", key, version: 1n, weight: NaN })));
    const touch = (expectedState: typeof state) => t.run((ctx) => vault.send(ctx, id, { type: "TOUCH" }, { expectedState }));
    expect(await touch(state)).toMatchObject({ status: "done" });
    expect(await touch({ ...state, key: new Uint8Array([1, 2, 4]).buffer })).toEqual({ status: "stale" });
    expect(await touch({ ...state, version: 2n })).toEqual({ status: "stale" });
    expect(await touch({ ...state, weight: 0 })).toEqual({ status: "stale" });
  });

  test("a wrong table's ID, a malformed payload, and a stored state the machine doesn't know or that's missing its data are refused", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Lamp" }, { type: "INSTALL" })));
    expect(await codeOf(t.run((ctx) => job.send(internal(ctx), lamp as never, { type: "FINISH" })))).toBe("NOT_FOUND");
    expect(await codeOf(t.run((ctx) => job.send(internal(ctx), id, { type: "HEARTBEAT", note: 5 } as never)))).toBe("INVALID_EVENT");
    // A row whose state isn't one of the machine's, or is a known kind
    // without its data (schema validation off, a migration, a bad import).
    const stored = (state: object) =>
      t.run((ctx) => {
        const db = { ...ctx.db, normalizeId: ctx.db.normalizeId, get: async () => ({ _id: id, owner: "mia", state }) };
        return codeOf(job.send(internal({ ...ctx, db } as never), id, { type: "FINISH" }));
      });
    expect(await stored({ kind: "lost" })).toBe("UNKNOWN_STATE");
    expect(await stored({ kind: "running", attempt: 1 })).toBe("UNKNOWN_STATE");
  });

  test("inspect checks the events it's given as send does (Astra's repro)", async () => {
    const t = initFixtureTest();
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Lamp" }, { type: "INSTALL" })));
    expect(await codeOf(t.run((ctx) => color.inspect(ctx, lamp, [{ type: "PAINT", hue: "red" } as never])))).toBe("INVALID_EVENT");
    expect(await codeOf(t.run((ctx) => color.inspect(ctx, lamp, [{ type: "NOPE" } as never])))).toBe("INVALID_EVENT");
  });
});

describe("links", () => {
  async function setup() {
    const t = initFixtureTest();
    const roomId = await created(t.run((ctx) => room.create(ctx, { name: "Lobby" }, { type: "OPEN", inside: 3 })));
    const guests: GenericId<"guests">[] = [];
    for (const name of ["Mia", "Sam", "Ali"]) guests.push(await created(t.run((ctx) => guest.create(ctx, { roomId, name }, { type: "ARRIVE" }))));
    const roomState = () => t.run(async (ctx) => (await ctx.db.get("rooms", roomId))!.state);
    const guestKinds = () => t.run(async (ctx) => Promise.all(guests.map(async (id) => (await ctx.db.get("guests", id))!.state.kind)));
    return { t, roomId, guests, roomState, guestKinds };
  }

  test("`from` tells the receiver which row sent it, and history says so", async () => {
    const { t, roomId, guests, roomState } = await setup();
    expect(await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }))).toEqual({ status: "done", from: "inside", to: "left" });
    expect(await roomState()).toEqual({ kind: "open", inside: 2, lastLeft: guests[0] });
    expect((await history(t, "room", roomId)).at(-1)).toMatchObject({ kind: "step", event: "GUEST_LEFT", by: `guest:${guests[0]}` });
  });

  test("a fan-out to the rows a query found: the ones that refuse are ignored, and recorded in the sender's history", async () => {
    const { t, roomId, guests, roomState, guestKinds } = await setup();
    await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    expect(await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }))).toEqual({ status: "done", from: "open", to: "closed" });
    expect((await roomState()).kind).toBe("closed");
    expect(await guestKinds()).toEqual(["left", "sentHome", "sentHome"]);
    // One row for the step, then one for what was ignored, in the order they happened.
    expect((await history(t, "room", roomId)).slice(-2).map(({ kind, event, reasons }) => [kind, event, reasons])).toEqual([
      ["step", "CLOSE", []],
      ["ignored", "CLOSE", [`guest ${guests[0]} refused ROOM_CLOSED: left is final. Nothing more can happen.`]],
    ]);
  });

  test("a guest can leave a closed room, and a purged one: the room refuses, and the guest leaves anyway", async () => {
    const { t, roomId, guests, guestKinds } = await setup();
    await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }));
    const late = await created(t.run((ctx) => guest.create(ctx, { roomId, name: "Kim" }, { type: "ARRIVE" })));
    expect(await t.run((ctx) => guest.send(ctx, late, { type: "LEAVE" }))).toMatchObject({ status: "done", to: "left" });
    expect((await history(t, "guest", late)).at(-1)).toMatchObject({ kind: "ignored", event: "LEAVE", reasons: [expect.stringContaining("refused GUEST_LEFT")] });
    expect(await guestKinds()).toEqual(["sentHome", "sentHome", "sentHome"]);
    // A closed room is final, so it can be purged. A room that's gone refuses the same way.
    await t.run((ctx) => room.purge(internal(ctx), roomId));
    const last = await created(t.run((ctx) => guest.create(ctx, { roomId, name: "Lee" }, { type: "ARRIVE" })));
    expect(await t.run((ctx) => guest.send(ctx, last, { type: "LEAVE" }))).toMatchObject({ status: "done", to: "left" });
    expect((await history(t, "guest", last)).at(-1)).toMatchObject({ kind: "ignored", reasons: [`room ${roomId} refused GUEST_LEFT: No rooms row ${roomId}.`] });
  });

  test("a cycle that ends runs to its end, and each hop sees the last one's state", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 5 })));
    await t.run((ctx) => ping.send(ctx, id, { type: "KICK" }));
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state)).toEqual({ kind: "counting", hits: 5, stopAt: 5 });
    // Each step's row is written as it's saved, before its links run: in order.
    expect((await history(t, "ping", id)).map(({ event }) => event)).toEqual(["CREATE", "KICK", "HIT", "HIT", "HIT", "HIT", "HIT"]);
  });

  test("a runaway cycle throws LINK_DEPTH, and rolls every hop back", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 1_000 })));
    expect(await codeOf(t.run((ctx) => ping.send(ctx, id, { type: "KICK" })))).toBe("LINK_DEPTH");
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state.hits)).toBe(0);
  });

  test("a fan-out within the budget is delivered; past it, LINK_BUDGET rolls it all back", async () => {
    const t = initFixtureTest();
    const make = (count: number) =>
      t.run(async (ctx) => {
        const ids = [];
        for (let index = 0; index < count; index++) ids.push(await created(ping.create(ctx, {}, { type: "CREATE", stopAt: 1 })));
        return ids;
      });
    const hits = () => t.run(async (ctx) => (await ctx.db.query("pings").collect()).map((row) => row.state.hits));
    const ids = await make(50);
    await t.run((ctx) => ping.send(ctx, ids[0], { type: "KICK_ALL" }));
    expect(await hits()).toEqual(Array(50).fill(1));
    await make(51);
    expect(await codeOf(t.run((ctx) => ping.send(ctx, ids[0], { type: "KICK_ALL" })))).toBe("LINK_BUDGET");
    expect((await hits()).slice(0, 50)).toEqual(Array(50).fill(1));
  });

  test("two sends on one ctx at once throw CONCURRENT_SEND: awaited in turn, both count", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 1 })));
    const hits = () => t.run(async (ctx) => (await ctx.db.get("pings", id))!.state.hits);
    const settled = await t.run(async (ctx) =>
      (await Promise.allSettled([ping.send(ctx, id, { type: "KICK" }), ping.send(ctx, id, { type: "KICK" })])).map((item) =>
        item.status === "rejected" ? (item.reason as ConvexError<{ code: string }>).data.code : item.value.status,
      ),
    );
    expect(settled).toEqual(["done", "CONCURRENT_SEND"]);
    expect(await hits()).toBe(1);
    await t.run(async (ctx) => {
      await ping.send(ctx, id, { type: "KICK" });
      await ping.send(ctx, id, { type: "KICK" });
    });
    expect(await hits()).toBe(3);
  });
});

describe("purge", () => {
  test("refuses a row that isn't in a final state unless forced, then deletes every timer on it, a stale one too, and records it", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    // A timer a refactor left behind: no state has it any more.
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("machineTimers").collect();
      await ctx.db.insert("machineTimers", { machine: "job", subject: id, event: "RENAMED", dueAt: row.dueAt, job: row.job });
    });
    expect(await timers(t, "job", id)).toHaveLength(3);
    expect(await codeOf(t.run((ctx) => job.purge(ctx as never, id)))).toBe("INTERNAL_ONLY");
    expect(await codeOf(t.run((ctx) => job.purge(internal(ctx), id)))).toBe("NOT_FINAL");
    await t.run((ctx) => job.purge(internal(ctx), id, { force: true }));
    expect(await t.run((ctx) => ctx.db.get("jobs", id))).toBeNull();
    expect(await timers(t, "job", id)).toEqual([]);
    expect((await history(t, "job", id)).at(-1)).toMatchObject({ kind: "purged", event: "", from: "running", to: "", by: "server", reasons: ["forced"] });
    await advance(t, MAX_RUN_MS + 1_000);
    expect(await history(t, "job", id)).toHaveLength(3);
  });

  test("pruning history is bounded, oldest first, and keeps what's newer", async () => {
    const t = initFixtureTest();
    const write = (count: number) =>
      t.run(async (ctx) => {
        for (let index = 0; index < count; index++)
          await ctx.db.insert("machineHistory", { machine: "job", subject: "j", kind: "step", event: "E", from: "a", to: "b", by: "server", reasons: [] });
      });
    await write(601);
    vi.advanceTimersByTime(1_000);
    const before = Date.now();
    await write(5);
    const prune = () => t.run((ctx) => machines.pruneHistory(ctx, { before }));
    expect(await prune()).toEqual({ deleted: 500, more: true });
    expect(await prune()).toEqual({ deleted: 101, more: false });
    expect(await t.run(async (ctx) => (await ctx.db.query("machineHistory").collect()).length)).toBe(5);
  });
});

describe("the checks at definition and in the catalog", () => {
  const rest = [color, job, poll, room, guest, ping, vault];

  test("every state field has exactly one machine, the library's tables are in the schema, and a machine joins one catalog", () => {
    expect(thrown(() => defineMachines(schema, rest))).toContain("lamps.powerState holds a state union, but no machine in the catalog is on it.");
    // A second machine on power's field, with other rules.
    const rival = defineMachine(
      schema,
      {
        name: "rival",
        table: "lamps",
        field: "powerState",
        callers: { anyone: "" },
        events: { anyone: { INSTALL: {} } },
        states: { start: { on: { INSTALL: { to: "off" } } }, off: {}, on: {} },
      },
      { callers: { anyone: () => true } },
    );
    expect(thrown(() => defineMachines(schema, [power, rival, ...rest]))).toContain("lamps.powerState belongs to power and rival: a state field has one machine.");
    // Two machines on one row are born together, so their starts take the same events.
    const lightOnly = defineMachine(
      schema,
      {
        name: "light",
        table: "lamps",
        field: "colorState",
        callers: { anyone: "" },
        events: { anyone: { SWITCH_ON: {} } },
        states: { start: { on: { SWITCH_ON: { to: "white" } } }, white: {}, colored: {} },
      },
      { callers: { anyone: () => true } },
    );
    expect(thrown(() => defineMachines(schema, [power, lightOnly, ...rest.slice(1)]))).toContain(
      "light and power share lamps, so their rows are born by one event: their starts must take the same events.",
    );
    const { machineTimers: _, ...noTimers } = schema.tables;
    expect(thrown(() => defineMachines(defineSchema(noTimers), [power, ...rest]))).toContain("The schema needs `...machineTables`: machineTimers is missing.");
    // The fixtures' catalog has them all already.
    expect(thrown(() => defineMachines(schema, [power, ...rest]))).toContain("power is already in a catalog");
  });

  test("names are plain and not reserved, and a role can't share a machine's name", () => {
    const named = (name: string, role: string, event: string) =>
      thrown(() =>
        defineMachine(
          tiny,
          { name, table: "things", callers: { [role]: "" }, events: { [role]: { [event]: {} } }, states: { start: { on: { [event]: { to: "here" } } }, here: {}, gone: {} } } as never,
          { callers: { [role]: () => true } } as never,
        ),
      );
    expect(named("server", "anyone", "MAKE")).toContain('"server" is reserved');
    expect(named("thing", "timer", "MAKE")).toContain('"timer" is reserved');
    expect(named("thing", "anyone", "start")).toContain('"start" is reserved');
    // v4 reserved these for history's columns. History has a `kind` now.
    expect(named("thing", "anyone", "remove")).toBe("");
    // A name with a dash or a space breaks a diagram's node, so it's refused.
    expect(named("thing", "anyone", "make-it")).toContain(`"make-it" isn't a plain name`);
    expect(named("my thing", "anyone", "MAKE")).toContain(`"my thing" isn't a plain name`);
    const things = defineSchema({ ...schema.tables, things: defineTable({ state: v.union(v.object({ kind: v.literal("here") })) }) });
    const thing = defineMachine(
      things,
      { name: "thing", table: "things", callers: { guest: "" }, events: { guest: { MAKE: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here: {} } },
      { callers: { guest: () => true } },
    );
    expect(thrown(() => defineMachines(things, [power, ...rest, thing]))).toContain(`thing's role "guest" is also a machine's name.`);
  });

  test("a payload field named `type`, two members with one kind, and an unguarded item before the end of a list are refused (Muse)", () => {
    const states = { start: { on: { MAKE: { to: "here" } } }, here: { on: { DROP: { to: "gone" } } }, gone: {} };
    expect(defineThing({ events: { anyone: { MAKE: {}, DROP: { type: v.string() } } }, states })).toContain(
      `DROP's payload has a field named "type", which is the event's own: rename it.`,
    );
    const twice = defineSchema({ ...machineTables, things: defineTable({ state: v.union(v.object({ kind: v.literal("here") }), v.object({ kind: v.literal("here"), extra: v.number() })) }) });
    expect(
      thrown(() =>
        defineMachine(twice, { name: "thing", table: "things", callers: { anyone: "" }, events: { anyone: { MAKE: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here: {} } } as never, {
          callers: { anyone: () => true },
        } as never),
      ),
    ).toContain(`Two members of things.state's union have kind "here": each state has one.`);
    const list = { start: { on: { MAKE: { to: "here" } } }, here: { on: { DROP: [{ to: "gone" }, { to: "gone", guard: "ok" }] } }, gone: {} };
    expect(defineThing({ events: { anyone: { MAKE: {}, DROP: {} } }, guards: { ok: "" }, states: list }, { callers: { anyone: () => true }, guards: { ok: () => true } })).toContain(
      `"here" on DROP: item 1 of its list has no guard, so the ones after it never run. Put it last.`,
    );
  });

  test("each link says what a refusal does, and a timer's step can't roll back, however far down its links (Fable, Muse)", () => {
    const events = { events: { anyone: { MAKE: {} }, thing: { PING: {} } } };
    const code = { callers: { anyone: () => true }, links: { "thing.PING": { targets: () => [] } } };
    const sending = (onRefused: string | undefined, on: object = {}) => ({
      states: {
        start: { on: { MAKE: { to: "here" } } },
        here: { timers: { LATE: { after: 1_000 } }, on: { LATE: { to: "gone" }, PING: { to: "gone" }, ...on } },
        gone: {},
      },
      ...events,
      onRefused,
    });
    expect(defineThing(sending(undefined, { LATE: { to: "gone", sends: [{ machine: "thing", event: "PING" }] } }), code)).toContain(
      `"here" on LATE sends PING to thing: say what a refusal does, \`onRefused: "rollback"\` or \`"ignore"\`.`,
    );
    expect(defineThing(sending(undefined, { LATE: { to: "gone", sends: [{ machine: "thing", event: "PING", onRefused: "rollback" }] } }), code)).toContain(
      `"here" on LATE is a timer's step, so its link to thing can't roll back: nobody receives the error`,
    );
    // Down its links: the timer's link is ignored, but its receiver's own link would roll back.
    const chained = defineSchema({ ...machineTables, things: tiny.tables.things, others: defineTable({ state: v.union(v.object({ kind: v.literal("idle") })) }) });
    const thing = defineMachine(
      chained,
      {
        name: "thing",
        table: "things",
        callers: { anyone: "" },
        events: { anyone: { MAKE: {} } },
        states: {
          start: { on: { MAKE: { to: "here" } } },
          here: { timers: { LATE: { after: 1_000 } }, on: { LATE: { to: "gone", sends: [{ machine: "other", event: "NUDGE", onRefused: "ignore" }] } } },
          gone: {},
        },
      },
      { callers: { anyone: () => true }, links: { "other.NUDGE": { targets: () => [] } } },
    );
    const other = defineMachine(
      chained,
      {
        name: "other",
        table: "others",
        callers: { anyone: "" },
        events: { anyone: { OPEN: {} }, thing: { NUDGE: {} }, other: { ECHO: {} } },
        states: { start: { on: { OPEN: { to: "idle" } } }, idle: { on: { NUDGE: { sends: [{ machine: "other", event: "ECHO", onRefused: "rollback" }] }, ECHO: {} } } },
      },
      { callers: { anyone: () => true }, links: { "other.ECHO": { targets: () => [] } } },
    );
    expect(thrown(() => defineMachines(chained, [thing, other], { timers: machines.fire as never }))).toContain(
      `thing's LATE timer in here, then other idle on NUDGE sends ECHO to other with onRefused "rollback", but it runs in a timer's step, where nobody receives the error. Use "ignore".`,
    );
  });

  test("an `at` timer must name a required number field: an optional one is refused", () => {
    const loose = defineSchema({
      ...machineTables,
      tasks: defineTable({ state: v.union(v.object({ kind: v.literal("waiting"), retryAt: v.optional(v.number()) }), v.object({ kind: v.literal("done") })) }),
    });
    const rules = {
      name: "task",
      table: "tasks",
      callers: { anyone: "" },
      events: { anyone: { MAKE: {} } },
      states: { start: { on: { MAKE: { to: "waiting" } } }, waiting: { timers: { DUE: { at: "retryAt" } }, on: { DUE: { to: "done" } } }, done: {} },
    };
    expect(thrown(() => defineMachine(loose, rules as never, { callers: { anyone: () => true } } as never))).toContain(
      `"waiting"'s timer DUE is at "retryAt", which isn't a required number field of its data.`,
    );
  });
});

describe("diagrams", () => {
  test("a state diagram draws how a row is born, each link with its policy, and a list in its order", () => {
    expect(stateDiagram(room.manifest)).toContain("open --> closed : CLOSE (anyone) / close, sends ROOM_CLOSED to guest (ignore)");
    expect(stateDiagram(room.manifest)).toContain("open --> open : GUEST_LEFT from guest / countOut");
    const jobs = stateDiagram(job.manifest);
    expect(jobs).toContain("[*] --> waiting : SUBMIT (owner) [1. later] / wait");
    expect(jobs).toContain("[*] --> queued : SUBMIT (owner) [else]");
    expect(jobs).toContain("running --> waiting : STALLED at deadline [1. retriesLeft] / backOff");
    expect(jobs).toContain("running --> failed : STALLED at deadline [else] / giveUp");
    // A fragment spread into two states is two edges: the diagram draws what runs.
    expect(jobs).toContain("queued --> failed : CANCEL (owner) / cancel");
    expect(jobs).toContain("waiting --> failed : CANCEL (owner) / cancel");
  });

  test("the linked diagram is every machine as a box, with its links and creates", () => {
    expect(linkedDiagram([room.manifest, guest.manifest]).split("\n")).toEqual([
      "flowchart LR",
      `  room["room<br/>rooms.state"]`,
      `  guest["guest<br/>guests.state"]`,
      `  room -.->|"ROOM_CLOSED (ignore)"| guest`,
      `  guest -.->|"GUEST_LEFT (ignore)"| room`,
    ]);
  });

  test("durations read as people say them", () => {
    expect([20_000, 1_209_600_000, 90_000, 3_600_000, 1_500].map(duration)).toEqual(["20 seconds", "14 days", "90 seconds", "1 hour", "1500 ms"]);
  });
});
