import { defineSchema, defineTable } from "convex/server";
import { ConvexError, v, type GenericId } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { color, guest, HEARTBEAT_MS, job, MAX_RUN_MS, ping, power, room, vault } from "./fixtures/machines.fixture";
import schema from "./fixtures/schema.fixture";
import { defineMachine, defineMachines, machineTables } from "./lib/machine";
import { duration, stateDiagram } from "./lib/mermaid";
import { advance, initFixtureTest } from "./test.setup";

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
const MIA = { subject: "mia" };
const jobState = (t: T, id: GenericId<"jobs">) => t.run(async (ctx) => (await ctx.db.get("jobs", id))!.state);
const history = (t: T, machine: string, subject: string) =>
  t.run((ctx) => ctx.db.query("machineHistory").withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject)).collect());
const timers = (t: T, machine: string, subject: string) =>
  t.run((ctx) => ctx.db.query("machineTimers").withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject)).collect());
async function created<R>(result: Promise<R>) {
  const done = (await result) as { status: string; id?: unknown };
  if (done.status !== "done") throw new Error(`Not created: ${JSON.stringify(done)}`);
  return done.id as R extends { id: infer Id } ? Id : never;
}
const startJob = async (t: T) => {
  const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
  await t.run((ctx) => job.sendServer(ctx, id, { type: "START" }));
  return id;
};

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
    expect((await history(t, "job", later)).map(({ event, from, to, by }) => [event, from, to, by])).toEqual([
      ["SUBMIT", "start", "waiting", "owner"],
      ["RETRY", "waiting", "running", "timer"],
    ]);
  });

  test("the role's check runs on create too, with the fields the row would have", async () => {
    const t = initFixtureTest();
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" }))).toEqual({
      status: "rejected",
      code: "not_allowed",
      reasons: ["Only the job's owner can do that."],
    });
    expect(await t.run((ctx) => ctx.db.query("jobs").collect())).toEqual([]);
    // Internal code skips it.
    expect((await t.run((ctx) => job.createServer(ctx, { owner: "mia" }, { type: "SUBMIT" }))).status).toBe("done");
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
  });
});

describe("timers", () => {
  test("a due time in the state's data: each heartbeat moves it, and it fires when they stop", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    for (let beat = 0; beat < 3; beat++) {
      await advance(t, HEARTBEAT_MS - 2_000);
      await t.run((ctx) => job.sendServer(ctx, id, { type: "HEARTBEAT", note: `beat ${beat}` }));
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
      await t.run((ctx) => job.sendServer(ctx, id, { type: "HEARTBEAT", note: "busy" }));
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

  test("inspect shows the pending timers, with their job's state, and this caller's events", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const inspection = await t.withIdentity(MIA).run((ctx) => job.inspect(ctx, id));
    expect(inspection).toMatchObject({
      kind: "running",
      events: [
        { event: "SUBMIT", allowed: false, code: "not_accepted" },
        { event: "CANCEL", allowed: false, code: "not_accepted" },
      ],
    });
    expect(inspection!.timers.map((timer) => [timer.event, timer.dueAt - Date.now(), timer.job])).toEqual(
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
    const beat = (note: string) => t.run((ctx) => job.sendServer(ctx, id, { type: "HEARTBEAT", note }));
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
});

describe("who may send what", () => {
  test("a role's events need its check; server events need sendServer; machines' and timers' events, neither", async () => {
    const t = initFixtureTest();
    const id = await created(t.withIdentity(MIA).run((ctx) => job.create(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect(await codeOf(t.run((ctx) => job.send(ctx, id, { type: "START" } as never)))).toBe("INVALID_EVENT");
    expect(await codeOf(t.run((ctx) => job.sendServer(ctx, id, { type: "STALLED" } as never)))).toBe("INVALID_EVENT");
    expect(await t.withIdentity({ subject: "sam" }).run((ctx) => job.send(ctx, id, { type: "CANCEL" }))).toMatchObject({ status: "rejected", code: "not_allowed" });
    expect(await t.withIdentity(MIA).run((ctx) => job.send(ctx, id, { type: "CANCEL" }))).toMatchObject({ status: "done", to: "failed" });
    expect((await history(t, "job", id)).at(-1)).toMatchObject({ event: "CANCEL", by: "owner" });
    // From internal code, a role's event skips the check.
    const other = await created(t.run((ctx) => job.createServer(ctx, { owner: "mia" }, { type: "SUBMIT" })));
    expect(await t.run((ctx) => job.sendServer(ctx, other, { type: "CANCEL" }))).toMatchObject({ status: "done" });
    expect((await history(t, "job", other)).at(-1)).toMatchObject({ event: "CANCEL", by: "server" });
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

  test("a wrong table's ID, a malformed payload and a stored state the machine doesn't know are refused cleanly", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    const lamp = await created(t.run((ctx) => power.create(ctx, { name: "Lamp" }, { type: "INSTALL" })));
    expect(await codeOf(t.run((ctx) => job.sendServer(ctx, lamp as never, { type: "FINISH" })))).toBe("NOT_FOUND");
    expect(await codeOf(t.run((ctx) => job.sendServer(ctx, id, { type: "HEARTBEAT", note: 5 } as never)))).toBe("INVALID_EVENT");
    // A row whose state isn't one of the machine's (schema validation off, or a bad import).
    const lost = await t.run((ctx) =>
      job.sendServer({ ...ctx, db: { ...ctx.db, normalizeId: ctx.db.normalizeId, get: async () => ({ _id: id, owner: "mia", state: { kind: "lost" } }) } }, id, { type: "FINISH" }).then(
        () => "ok",
        (error: ConvexError<{ code: string }>) => error.data.code,
      ),
    );
    expect(lost).toBe("UNKNOWN_STATE");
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
    const result = await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    expect(result).toMatchObject({ status: "done", sent: [{ machine: "room", event: "GUEST_LEFT", status: "done", to: "open" }] });
    expect(await roomState()).toEqual({ kind: "open", inside: 2, lastLeft: guests[0] });
    expect((await history(t, "room", roomId)).at(-1)).toMatchObject({ event: "GUEST_LEFT", by: `guest:${guests[0]}` });
  });

  test("a fan-out to the rows a query found: the ones that refuse are ignored, and recorded in the sender's history", async () => {
    const { t, roomId, guests, roomState, guestKinds } = await setup();
    await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    const result = await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }));
    expect(result).toMatchObject({
      status: "done",
      to: "closed",
      sent: [
        { id: guests[0], status: "ignored", reasons: ["left is final. Nothing more can happen."] },
        { id: guests[1], status: "done", to: "sentHome" },
        { id: guests[2], status: "done", to: "sentHome" },
      ],
    });
    expect((await roomState()).kind).toBe("closed");
    expect(await guestKinds()).toEqual(["left", "sentHome", "sentHome"]);
    expect((await history(t, "room", roomId)).at(-1)).toMatchObject({
      event: "CLOSE",
      ignored: [`guest ${guests[0]} refused ROOM_CLOSED: left is final. Nothing more can happen.`],
    });
  });

  test("a guest can leave a closed room, and a gone one: the room refuses, and the guest leaves anyway", async () => {
    const { t, roomId, guests, guestKinds } = await setup();
    await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }));
    const late = await created(t.run((ctx) => guest.create(ctx, { roomId, name: "Kim" }, { type: "ARRIVE" })));
    expect(await t.run((ctx) => guest.send(ctx, late, { type: "LEAVE" }))).toMatchObject({ status: "done", to: "left", sent: [{ machine: "room", status: "ignored" }] });
    expect((await history(t, "guest", late)).at(-1)).toMatchObject({ event: "LEAVE", ignored: [expect.stringContaining("refused GUEST_LEFT")] });
    expect(await guestKinds()).toEqual(["sentHome", "sentHome", "sentHome"]);
    // A room that's been removed refuses the same way.
    await t.run((ctx) => room.remove(ctx, roomId));
    const last = await created(t.run((ctx) => guest.create(ctx, { roomId, name: "Lee" }, { type: "ARRIVE" })));
    expect(await t.run((ctx) => guest.send(ctx, last, { type: "LEAVE" }))).toMatchObject({
      status: "done",
      sent: [{ machine: "room", status: "ignored", reasons: [`No rooms row ${roomId}.`] }],
    });
  });

  test("a cycle that ends runs to its end, and each hop sees the last one's state", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 5 })));
    const result = await t.run((ctx) => ping.send(ctx, id, { type: "KICK" }));
    expect(result.status === "done" && result.sent.map((item) => item.event)).toEqual(["HIT", "HIT", "HIT", "HIT", "HIT"]);
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state)).toEqual({ kind: "counting", hits: 5, stopAt: 5 });
  });

  test("a runaway cycle throws LINK_DEPTH, and rolls every hop back", async () => {
    const t = initFixtureTest();
    const id = await created(t.run((ctx) => ping.create(ctx, {}, { type: "CREATE", stopAt: 1_000 })));
    expect(await codeOf(t.run((ctx) => ping.send(ctx, id, { type: "KICK" })))).toBe("LINK_DEPTH");
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", id))!.state.hits)).toBe(0);
  });

  test("a fan-out within the budget is delivered; past it, LINK_BUDGET rolls it all back", async () => {
    const t = initFixtureTest();
    const make = (count: number) => t.run(async (ctx) => {
      const ids = [];
      for (let index = 0; index < count; index++) ids.push(await created(ping.create(ctx, {}, { type: "CREATE", stopAt: 1 })));
      return ids;
    });
    const ids = await make(50);
    const result = await t.run((ctx) => ping.send(ctx, ids[0], { type: "KICK_ALL" }));
    expect(result.status === "done" && result.sent).toHaveLength(50);
    await make(51);
    expect(await codeOf(t.run((ctx) => ping.send(ctx, ids[0], { type: "KICK_ALL" })))).toBe("LINK_BUDGET");
    expect(await t.run(async (ctx) => (await ctx.db.get("pings", ids[1]))!.state.hits)).toBe(1);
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

describe("remove", () => {
  test("deletes the row, cancels its timers, and records it", async () => {
    const t = initFixtureTest();
    const id = await startJob(t);
    expect(await timers(t, "job", id)).toHaveLength(2);
    await t.run((ctx) => job.remove(ctx, id));
    expect(await t.run((ctx) => ctx.db.get("jobs", id))).toBeNull();
    expect(await timers(t, "job", id)).toEqual([]);
    expect((await history(t, "job", id)).at(-1)).toMatchObject({ event: "remove", from: "running", to: "removed", by: "app" });
    await advance(t, MAX_RUN_MS + 1_000);
    expect(await history(t, "job", id)).toHaveLength(3);
  });
});

describe("the checks at definition and in the catalog", () => {
  const rest = [color, job, room, guest, ping, vault];

  test("every state field has exactly one machine, and the library's tables are in the schema", () => {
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
    expect(thrown(() => defineMachines(schema, [power, lightOnly, job, room, guest, ping, vault]))).toContain(
      "light and power share lamps, so their rows are born by one event: their starts must take the same events.",
    );
    const { machineTimers: _, ...noTimers } = schema.tables;
    expect(thrown(() => defineMachines(defineSchema(noTimers), [power, ...rest]))).toContain("The schema needs `...machineTables`: machineTimers is missing.");
  });

  test("reserved words can't be names, and a role can't share a machine's name", () => {
    const tiny = defineSchema({ ...machineTables, things: defineTable({ state: v.union(v.object({ kind: v.literal("here") })) }) });
    const define = (name: string, role: string, event: string) =>
      thrown(() =>
        defineMachine(
          tiny,
          { name, table: "things", callers: { [role]: "" }, events: { [role]: { [event]: {} } }, states: { start: { on: { [event]: { to: "here" } } }, here: {} } } as never,
          { callers: { [role]: () => true } } as never,
        ),
      );
    expect(define("server", "anyone", "MAKE")).toContain('"server" is reserved');
    expect(define("thing", "timer", "MAKE")).toContain('"timer" is reserved');
    expect(define("thing", "anyone", "remove")).toContain('"remove" is reserved');
    expect(thrown(() => defineMachines(schema, [power, color, job, room, guest, ping, vault, defineMachine(
      defineSchema({ ...schema.tables, things: defineTable({ state: v.union(v.object({ kind: v.literal("here") })) }) }),
      { name: "thing", table: "things", callers: { guest: "" }, events: { guest: { MAKE: {} } }, states: { start: { on: { MAKE: { to: "here" } } }, here: {} } },
      { callers: { guest: () => true } },
    )]))).toContain('thing\'s role "guest" is also a machine\'s name.');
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

test("the diagram draws how a row is born, and a refusal a link ignores", () => {
  const diagram = stateDiagram(room.manifest);
  expect(diagram).toContain("[*] --> open : OPEN (anyone) / open");
  expect(diagram).toContain("open --> closed : CLOSE (anyone) / close, sends ROOM_CLOSED to guest (a refusal is ignored)");
  expect(diagram).toContain("open --> open : GUEST_LEFT from guest / countOut");
});

test("durations read as people say them", () => {
  expect([20_000, 1_209_600_000, 90_000, 3_600_000, 1_500].map(duration)).toEqual(["20 seconds", "14 days", "90 seconds", "1 hour", "1500 ms"]);
});
