import { ConvexError, type GenericId } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { components } from "./_generated/api";
import { asPublic, asServer, color, guest, HEARTBEAT_MS, job, MAX_RUN_MS, power, room } from "./fixtures/machines.fixture";
import { checkLinks } from "./lib/machine";
import { duration, stateDiagram } from "./lib/mermaid";
import { project } from "./project";
import { advance, initConvexTest } from "./test.setup";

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

type T = ReturnType<typeof initConvexTest>;
const jobRow = (t: T, id: GenericId<"jobs">) => t.run(async (ctx) => (await ctx.db.get("jobs", id))!.state);
const startJob = async (t: T) => {
  const id = await t.run((ctx) => job.create(ctx, { owner: "Mia", state: { kind: "queued" } }));
  await t.run((ctx) => job.send(asServer(ctx), id, { type: "START" }));
  return id;
};

describe("create", () => {
  test("starts a row in any start state, with its data, and arms that state's timers", async () => {
    const t = initConvexTest();
    const retryAt = Date.now() + 5_000;
    const id = await t.run((ctx) => job.create(ctx, { owner: "Mia", state: { kind: "waiting", attempt: 1, retryAt } }));
    expect(await jobRow(t, id)).toEqual({ kind: "waiting", attempt: 1, retryAt });
    await advance(t, 4_900);
    expect((await jobRow(t, id)).kind).toBe("waiting");
    await advance(t, 200);
    expect(await jobRow(t, id)).toMatchObject({ kind: "running", attempt: 2 });
    // A state that isn't a start is refused.
    expect(
      await codeOf(t.run((ctx) => job.create(ctx, { owner: "Mia", state: { kind: "done", attempt: 1 } } as never))),
    ).toBe("NOT_A_START");
  });

  test("two machines on one row: both start, and each steps on its own field", async () => {
    const t = initConvexTest();
    const lamp = await t.run((ctx) =>
      power.create(ctx, { name: "Desk lamp", powerState: { kind: "off" }, colorState: { kind: "colored", hue: 30 } }),
    );
    const row = () => t.run(async (ctx) => (await ctx.db.get("lamps", lamp))!);
    await t.run((ctx) => power.send(ctx, lamp, { type: "TURN_ON" }));
    await t.run((ctx) => color.send(ctx, lamp, { type: "RESET" }));
    expect(await row()).toMatchObject({ powerState: { kind: "on", since: expect.any(Number) }, colorState: { kind: "white" } });
    await t.run((ctx) => power.send(ctx, lamp, { type: "TURN_OFF" }));
    expect(await row()).toMatchObject({ powerState: { kind: "off" }, colorState: { kind: "white" } });
    // Each machine checks its own start states, on any create of the row.
    expect(
      await codeOf(
        t.run((ctx) =>
          color.create(ctx, { name: "Lamp", powerState: { kind: "on", since: 1 } as never, colorState: { kind: "white" } }),
        ),
      ),
    ).toBe("NOT_A_START");
  });
});

describe("timers", () => {
  test("a due time in the state's data: each heartbeat moves it, and it fires when they stop", async () => {
    const t = initConvexTest();
    const id = await startJob(t);
    for (let beat = 0; beat < 3; beat++) {
      await advance(t, HEARTBEAT_MS - 2_000);
      await t.run((ctx) => job.send(asServer(ctx), id, { type: "HEARTBEAT", note: `beat ${beat}` }));
    }
    expect((await jobRow(t, id)).kind).toBe("running");
    await advance(t, HEARTBEAT_MS + 100);
    // STALLED fired, and its guarded choice backed off: attempt 1 waits 4 seconds.
    expect(await jobRow(t, id)).toMatchObject({ kind: "waiting", attempt: 1 });
  });

  test("two timers in one state: the fixed one fires even while heartbeats hold the other off", async () => {
    const t = initConvexTest();
    const id = await startJob(t);
    for (let elapsed = 0; elapsed < MAX_RUN_MS; elapsed += 5_000) {
      await t.run((ctx) => job.send(asServer(ctx), id, { type: "HEARTBEAT", note: "busy" }));
      await advance(t, 5_000);
    }
    expect(await jobRow(t, id)).toEqual({ kind: "failed", attempt: 1, reason: "TOO_LONG" });
    // Leaving `running` cancelled STALLED with it: nothing is pending.
    const pending = await t.run((ctx) => ctx.runQuery(components.machineStore.timers.list, { machine: "job", subject: id }));
    expect(pending).toEqual([]);
  });

  test("a timer chooses through guards, and the backoff grows from the data", async () => {
    const t = initConvexTest();
    const id = await startJob(t);
    const seen: string[] = [];
    for (let hop = 0; hop < 7; hop++) {
      await advance(t, 20_000);
      const state = await jobRow(t, id);
      seen.push(`${state.kind} ${"attempt" in state ? state.attempt : 0}`);
      if (state.kind === "failed") break;
    }
    // Stalled, waits 4 s; runs again, stalls, waits 16 s; third stall fails: no retries left.
    expect(seen.at(-1)).toBe("failed 3");
    expect(await jobRow(t, id)).toEqual({ kind: "failed", attempt: 3, reason: "STALLED" });
  });

  test("inspect shows the pending timers, and what each caller event would do", async () => {
    const t = initConvexTest();
    const id = await startJob(t);
    const inspection = await t.run((ctx) => job.inspect(ctx, id));
    expect(inspection).toMatchObject({
      kind: "running",
      events: [
        { event: "CANCEL", caller: "public", allowed: false, code: "not_accepted" },
        { event: "START", caller: "server", allowed: false },
        { event: "HEARTBEAT", caller: "server", allowed: "needs_input", to: null },
        { event: "FINISH", caller: "server", allowed: true, to: "done" },
      ],
    });
    expect(inspection!.timers.map((timer) => [timer.event, timer.dueAt - Date.now(), timer.stuck])).toEqual(
      expect.arrayContaining([
        ["STALLED", HEARTBEAT_MS, false],
        ["TOO_LONG", MAX_RUN_MS, false],
      ]),
    );
  });
});

describe("staying put", () => {
  test("an effect returns only what changes, or spreads the old state: both keep the rest", async () => {
    const t = initConvexTest();
    const id = await startJob(t);
    const before = await jobRow(t, id);
    await t.run((ctx) => job.send(asServer(ctx), id, { type: "HEARTBEAT", note: "half way" }));
    expect(await jobRow(t, id)).toEqual({ ...before, note: "half way" });
    // `...state` carries `kind`, which the library owns, so it just works.
    vi.spyOn(job.implementation.effects, "beat").mockImplementationOnce(async (_ctx, { state, event }) => ({
      ...state,
      note: event.note,
    }));
    await t.run((ctx) => job.send(asServer(ctx), id, { type: "HEARTBEAT", note: "nearly" }));
    expect(await jobRow(t, id)).toEqual({ ...before, note: "nearly" });
  });
});

describe("who may send what", () => {
  test("server events need the internal mutation's ctx; public events don't", async () => {
    const t = initConvexTest();
    const id = await t.run((ctx) => job.create(ctx, { owner: "Mia", state: { kind: "queued" } }));
    expect(await codeOf(t.run((ctx) => job.send(asPublic(ctx) as never, id, { type: "START" })))).toBe("SERVER_EVENT");
    expect(await codeOf(t.run((ctx) => job.send(ctx as never, id, { type: "START" })))).toBe("SERVER_EVENT");
    expect((await jobRow(t, id)).kind).toBe("queued");
    // Received events and timers' events can't be sent by anyone.
    expect(await codeOf(t.run((ctx) => job.send(asServer(ctx), id, { type: "STALLED" } as never)))).toBe("INVALID_EVENT");
    expect(await codeOf(t.run((ctx) => job.send(asPublic(ctx), id, { type: "CANCEL" })))).toBe("ok");
  });

  test("expectedState refuses a stale click", async () => {
    const t = initConvexTest();
    const id = await t.run((ctx) => job.create(ctx, { owner: "Mia", state: { kind: "queued" } }));
    const seen = await jobRow(t, id);
    await t.run((ctx) => job.send(asServer(ctx), id, { type: "START" }));
    expect(await t.run((ctx) => job.send(ctx, id, { type: "CANCEL" }, { expectedState: seen }))).toEqual({ status: "stale" });
    const now = await jobRow(t, id);
    await t.run((ctx) => job.send(asServer(ctx), id, { type: "FINISH" }, { expectedState: now }));
    expect((await jobRow(t, id)).kind).toBe("done");
  });
});

describe("links", () => {
  async function setup() {
    const t = initConvexTest();
    const roomId = await t.run((ctx) => room.create(ctx, { name: "Lobby", state: { kind: "open", inside: 3 } }));
    const guests = await t.run(async (ctx) => {
      const ids: GenericId<"guests">[] = [];
      for (const name of ["Mia", "Sam", "Ali"])
        ids.push(await guest.create(ctx, { roomId, name, state: { kind: "inside" } }));
      return ids;
    });
    const roomState = () => t.run(async (ctx) => (await ctx.db.get("rooms", roomId))!.state);
    const guestKinds = () =>
      t.run(async (ctx) => Promise.all(guests.map(async (id) => (await ctx.db.get("guests", id))!.state.kind)));
    const history = (machine: string, subject: string) =>
      t.run(async (ctx) =>
        (await ctx.runQuery(components.machineStore.history.list, { machine, subject, paginationOpts: { numItems: 50, cursor: null } })).page,
      );
    return { t, roomId, guests, roomState, guestKinds, history };
  }

  test("a link carries a typed payload", async () => {
    const { t, guests, roomState } = await setup();
    const result = await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    expect(result).toMatchObject({ status: "done", sent: [{ machine: "room", event: "GUEST_LEFT", status: "done", to: "open" }] });
    expect(await roomState()).toEqual({ kind: "open", inside: 2, lastLeft: guests[0] });
  });

  test("a link fans out to rows a query found, and the ones that refuse don't roll the sender back", async () => {
    const { t, roomId, guests, roomState, guestKinds, history } = await setup();
    await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    const result = await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }));
    expect(result).toMatchObject({
      status: "done",
      to: "closed",
      sent: [
        { id: guests[0], status: "rejected", reasons: ["left is final. Nothing more can happen."] },
        { id: guests[1], status: "done", to: "sentHome" },
        { id: guests[2], status: "done", to: "sentHome" },
      ],
    });
    expect((await roomState()).kind).toBe("closed");
    expect(await guestKinds()).toEqual(["left", "sentHome", "sentHome"]);
    // The refusal is on the record of the machine that refused it.
    expect((await history("guest", guests[0]))[0]).toMatchObject({
      event: "ROOM_CLOSED",
      from: "left",
      to: "left",
      by: `room:${roomId}`,
      refused: "left is final. Nothing more can happen.",
    });
  });

  test("a guest can leave a closed room: the room refuses the news, and the guest still leaves", async () => {
    const { t, roomId, guests, guestKinds, history } = await setup();
    await t.run((ctx) => room.send(ctx, roomId, { type: "CLOSE" }));
    // Sent home already; a fresh guest arrives late and leaves.
    const late = await t.run((ctx) => guest.create(ctx, { roomId, name: "Kim", state: { kind: "inside" } }));
    const result = await t.run((ctx) => guest.send(ctx, late, { type: "LEAVE" }));
    expect(result).toMatchObject({ status: "done", to: "left", sent: [{ machine: "room", status: "rejected" }] });
    expect(await t.run(async (ctx) => (await ctx.db.get("guests", late))!.state.kind)).toBe("left");
    expect((await history("room", roomId))[0]).toMatchObject({ event: "GUEST_LEFT", refused: expect.any(String) });
    expect(await guestKinds()).toEqual(["sentHome", "sentHome", "sentHome"]);
  });

  test("links are declared: an effect can't send what its transition doesn't, or send directly", async () => {
    const { t, roomId, guests } = await setup();
    vi.spyOn(room.implementation.effects, "countOut").mockImplementationOnce(async (_ctx, { state, send }) => {
      send(guest, guests[1], { type: "ROOM_CLOSED" }); // GUEST_LEFT declares no sends
      return { inside: state.inside - 1 };
    });
    expect(await codeOf(t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" })))).toBe("UNDECLARED_SEND");
    vi.spyOn(room.implementation.effects, "countOut").mockImplementationOnce(async (ctx, { state }) => {
      await guest.send(ctx as never, guests[1], { type: "LEAVE" });
      return { inside: state.inside - 1 };
    });
    expect(await codeOf(t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" })))).toBe("SEND_IN_EFFECT");
    // Each failed attempt rolled back whole: the guest is still inside.
    expect(await t.run(async (ctx) => (await ctx.db.get("guests", guests[0]))!.state.kind)).toBe("inside");
    expect(await t.run(async (ctx) => (await ctx.db.get("rooms", roomId))!.state)).toEqual({ kind: "open", inside: 3 });
  });

  test("a link to a row that's gone is refused, and the sender stands", async () => {
    const { t, roomId, guests, guestKinds } = await setup();
    await t.run((ctx) => ctx.db.delete("rooms", roomId));
    const result = await t.run((ctx) => guest.send(ctx, guests[0], { type: "LEAVE" }));
    expect(result).toMatchObject({ status: "done", sent: [{ machine: "room", status: "rejected", reasons: [`No rooms row ${roomId}.`] }] });
    expect(await guestKinds()).toEqual(["left", "inside", "inside"]);
  });

  test("checkLinks finds links that don't line up", () => {
    expect(checkLinks([room.manifest, guest.manifest])).toEqual([]);
    const wrong = structuredClone(guest.manifest);
    wrong.transitions.find((item) => item.event === "LEAVE")!.sends = ["room.GUEST_GONE"];
    expect(checkLinks([room.manifest, wrong])).toEqual([
      "room receives GUEST_LEFT from guest, which never sends it.",
      "guest inside on LEAVE sends GUEST_GONE to room, which doesn't receive it from guest.",
    ]);
    expect(checkLinks([room.manifest])).toEqual([
      'room open on CLOSE sends to "guest", which isn\'t defined.',
      'room receives GUEST_LEFT from "guest", which isn\'t defined.',
    ]);
  });
});

test("a state in two groups is drawn once: the second group's transitions come from each of its states", () => {
  const manifest = structuredClone(project.manifest);
  manifest.groups.push({ name: "busy", label: "Something is building", states: ["building", "editing"] });
  manifest.transitions.push({ from: "busy", group: true, event: "DELETE", to: "deleted", guards: [], sends: [], creates: [] });
  const diagram = stateDiagram(manifest);
  expect(diagram.match(/as editing/g)).toHaveLength(1);
  expect(diagram).toContain("  state hasApp {");
  expect(diagram).not.toContain("state busy {");
  expect(diagram).toContain("  building --> deleted : DELETE (Something is building)");
  expect(diagram).toContain("  editing --> deleted : DELETE (Something is building)");
});

test("durations read as people say them", () => {
  expect([20_000, 1_209_600_000, 90_000, 3_600_000, 1_500].map(duration)).toEqual([
    "20 seconds",
    "14 days",
    "90 seconds",
    "1 hour",
    "1500 ms",
  ]);
});
