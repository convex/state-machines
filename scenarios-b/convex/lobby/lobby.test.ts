import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { advance, codeOf, initConvexTest } from "../test.setup";
import { COUNTDOWN_MS } from "./match";
import { player } from "./player";

// Scenario 7: a match (the parent) and its players (child rows with their
// own machine), on convex-test's fake clock.

const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>(
  "writes.fixture:patch",
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function setup({ minPlayers = 2, maxPlayers = 4 } = {}) {
  const t = initConvexTest();
  const { matchId, playerId: mia } = await t.mutation(api.lobby.functions.createMatch, {
    name: "Friday night",
    host: "Mia",
    minPlayers,
    maxPlayers,
  });
  const join = async (name: string) => {
    const result = await t.mutation(api.lobby.functions.join, { matchId, name });
    if (!("playerId" in result)) throw new Error(`${name} couldn't join: ${JSON.stringify(result)}`);
    return result.playerId;
  };
  const ready = (...ids: Id<"players">[]) =>
    Promise.all(ids.map((playerId) => t.mutation(api.lobby.functions.ready, { playerId })));
  const leave = (playerId: Id<"players">) => t.mutation(api.lobby.functions.leave, { playerId });
  const start = (playerId: Id<"players">) => t.mutation(api.lobby.functions.start, { matchId, playerId });
  const row = async () => (await t.run((ctx) => ctx.db.get("matches", matchId)))!;
  const phase = async () => (await row()).phase;
  const seats = async (...ids: Id<"players">[]) =>
    Promise.all(ids.map(async (id) => (await t.run((ctx) => ctx.db.get("players", id)))!.seat.status));
  return { t, matchId, mia, join, ready, leave, start, row, phase, seats };
}

// Mia hosts, Ann and Bo join, all three are ready, and Mia starts it.
async function countingDown() {
  const m = await setup();
  const ann = await m.join("Ann");
  const bo = await m.join("Bo");
  await m.ready(m.mia, ann, bo);
  expect((await m.start(m.mia)).status).toBe("transitioned");
  return { ...m, ann, bo };
}

describe("the lobby", () => {
  test("fills, readies, counts down for 10 seconds and starts every ready player", async () => {
    const m = await setup();
    expect(await m.phase()).toEqual({ status: "waiting", host: m.mia });
    const ann = await m.join("Ann");
    expect(await m.start(m.mia)).toMatchObject({ status: "rejected", reasons: ["Not everyone is ready."] });
    await m.ready(m.mia, ann);
    expect(await m.start(ann)).toMatchObject({ status: "rejected", reasons: ["Only the host can start the match."] });
    await m.start(m.mia);
    expect(await m.phase()).toEqual({
      status: "countdown",
      host: m.mia,
      timer: { job: expect.any(String), dueAt: Date.now() + COUNTDOWN_MS, attempt: 0 },
    });
    // Nobody joins a match that's counting down.
    expect(await m.t.mutation(api.lobby.functions.join, { matchId: m.matchId, name: "Late" })).toMatchObject({
      status: "rejected",
      code: "not_accepted",
    });

    await advance(m.t, COUNTDOWN_MS);
    // The timer's step, and the follow-up that starts each player, in one transaction.
    expect(await m.phase()).toEqual({ status: "in_progress", startedAt: Date.now() });
    expect(await m.seats(m.mia, ann)).toEqual(["playing", "playing"]);
  });

  test("refuses a player over the limit", async () => {
    const m = await setup({ maxPlayers: 2 });
    await m.join("Ann");
    expect(await m.t.mutation(api.lobby.functions.join, { matchId: m.matchId, name: "Bo" })).toMatchObject({
      status: "rejected",
      reasons: ["The match is full."],
    });
  });

  test("passes the host to the next to have joined when the host leaves", async () => {
    const m = await setup();
    const ann = await m.join("Ann");
    const bo = await m.join("Bo");
    await m.leave(m.mia);
    expect(await m.phase()).toEqual({ status: "waiting", host: ann });
    // Someone else leaving keeps the host.
    await m.leave(bo);
    expect(await m.phase()).toEqual({ status: "waiting", host: ann });
  });

  test("is abandoned when everyone leaves before it starts", async () => {
    const m = await setup();
    const ann = await m.join("Ann");
    await m.leave(m.mia);
    await m.leave(ann);
    expect(await m.phase()).toEqual({ status: "abandoned", abandonedAt: Date.now() });
  });
});

describe("the countdown", () => {
  test("is cancelled when someone leaves, and the host passes on if it was them", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS / 2);
    await m.leave(m.mia);
    // Back to waiting: leaving `countdown` dropped its timer, so the delivery
    // that would have started the match finds nothing to fire.
    expect(await m.phase()).toEqual({ status: "waiting", host: m.ann });
    await advance(m.t, COUNTDOWN_MS);
    expect((await m.phase()).status).toBe("waiting");
    expect(await m.seats(m.ann, m.bo)).toEqual(["ready", "ready"]);

    // The two left can start again, with a fresh 10 seconds.
    await m.start(m.ann);
    await advance(m.t, COUNTDOWN_MS);
    expect((await m.phase()).status).toBe("in_progress");
  });
});

describe("the match", () => {
  test("ends when one player is left, and the last one standing wins", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    const rev = (await m.row()).phaseRev;

    await m.leave(m.ann);
    // A link the match refused would roll Ann's leave back, so it accepts
    // the news with a step that stays put, and still bumps its rev.
    expect(await m.row()).toMatchObject({ phase: { status: "in_progress" }, phaseRev: rev + 1 });

    const last = await m.leave(m.bo);
    expect(last).toMatchObject({
      status: "transitioned",
      to: "left",
      sent: [{ machine: "match", event: "PLAYER_LEFT", to: "finished" }],
    });
    expect(await m.phase()).toEqual({ status: "finished", winner: m.mia, finishedAt: Date.now() });
    expect(await m.seats(m.mia, m.ann, m.bo)).toEqual(["won", "left", "left"]);
    // A winner can't leave a finished match.
    expect(await m.leave(m.mia)).toMatchObject({ status: "rejected", code: "not_accepted" });
  });

  test("MATCH_STARTED and WON are caller events, so their guards ask the match", async () => {
    const m = await countingDown();
    const early = await m.t.run((ctx) => player.send(ctx, m.ann, { type: "MATCH_STARTED" }));
    expect(early).toMatchObject({ status: "rejected", reasons: ["The match hasn't started."] });
    await advance(m.t, COUNTDOWN_MS);
    const claim = await m.t.run((ctx) => player.send(ctx, m.ann, { type: "WON" }));
    expect(claim).toMatchObject({ status: "rejected", reasons: ["The match isn't over, or someone else won it."] });
  });

  test("a plain send skips the follow-up, and leaves the winner playing in a finished match", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    await m.leave(m.ann);
    // `player.send` instead of the endpoint's `sendThen`: the match finishes,
    // but nobody tells Mia she won.
    await m.t.run((ctx) => player.send(ctx, m.bo, { type: "LEAVE" }));
    expect((await m.phase()).status).toBe("finished");
    expect(await m.seats(m.mia)).toEqual(["playing"]);
    // And now she can't leave either: the finished match refuses the news,
    // and a refused link rolls her step back.
    expect(await codeOf(m.leave(m.mia))).toBe("LINK_REJECTED");
    expect(await m.seats(m.mia)).toEqual(["playing"]);
  });

  test("an agent's shortcut, handing the host over by writing the phase, is refused", async () => {
    const m = await setup();
    const ann = await m.join("Ann");
    expect(
      await codeOf(
        m.t.mutation(patch, { table: "matches", id: m.matchId, value: { phase: { status: "waiting", host: ann } } }),
      ),
    ).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    // A player's seat too.
    expect(await codeOf(m.t.mutation(patch, { table: "players", id: ann, value: { seat: { status: "ready" } } }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
  });
});
