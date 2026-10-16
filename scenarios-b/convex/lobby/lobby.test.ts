import { callbacks } from "../../capture.setup";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { machines } from "../machines";
import { advance, codeOf, historyOf, initConvexTest, asInternal } from "../test.setup";
import { COUNTDOWN_MS, match } from "./match";
import { player } from "./player";

// Scenario 7: a match (the parent) and its players (child rows with their
// own machine), on convex-test's fake clock.

const patch = makeFunctionReference<"mutation", { table: string; id: string; value: unknown }>("writes.fixture:patch");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup({ minPlayers = 2, maxPlayers = 4 } = {}) {
  const t = initConvexTest();
  const { matchId, playerId: mia } = await t.mutation(api.lobby.functions.createMatch, { name: "Friday night", host: "Mia", minPlayers, maxPlayers });
  const join = async (name: string) => {
    const result = await t.mutation(api.lobby.functions.join, { matchId, name });
    if (!("playerId" in result)) throw new Error(`${name} couldn't join: ${JSON.stringify(result)}`);
    return result.playerId;
  };
  const ready = (...ids: Id<"players">[]) => Promise.all(ids.map((playerId) => t.mutation(api.lobby.functions.ready, { playerId })));
  const leave = (playerId: Id<"players">) => t.mutation(api.lobby.functions.leave, { playerId });
  // The player's identity is who's asking.
  const start = (playerId: Id<"players">) => t.withIdentity({ subject: playerId }).mutation(api.lobby.functions.start, { matchId });
  const state = async () => (await t.run((ctx) => ctx.db.get("matches", matchId)))!.state;
  const seats = async (...ids: Id<"players">[]) => Promise.all(ids.map(async (id) => (await t.run((ctx) => ctx.db.get("players", id)))!.state.kind));
  return { t, matchId, mia, join, ready, leave, start, state, seats };
}

// Mia hosts, Ann and Bo join, all three are ready, and Mia starts it.
async function countingDown() {
  const m = await setup();
  const ann = await m.join("Ann");
  const bo = await m.join("Bo");
  await m.ready(m.mia, ann, bo);
  expect((await m.start(m.mia)).status).toBe("done");
  return { ...m, ann, bo };
}

describe("the lobby", () => {
  test("fills, readies, counts down for 10 seconds and starts every ready player", async () => {
    const m = await setup();
    expect(await m.state()).toEqual({ kind: "waiting", host: m.mia });
    const ann = await m.join("Ann");
    expect(await m.start(m.mia)).toMatchObject({ status: "rejected", reasons: ["Not everyone is ready."] });
    await m.ready(m.mia, ann);
    expect(await m.start(ann)).toMatchObject({ status: "rejected", reasons: ["Only the host can start the match."] });
    // Each caller's buttons: the host's START is allowed, a guest's isn't.
    const startFor = async (playerId: Id<"players">) =>
      (await m.t.withIdentity({ subject: playerId }).query(api.lobby.functions.nextSteps, { matchId: m.matchId }))!.events.find(
        (step) => step.event === "START",
      );
    expect(await startFor(m.mia)).toMatchObject({ allowed: true, to: "countdown" });
    expect(await startFor(ann)).toBeUndefined();

    await m.start(m.mia);
    expect(await m.state()).toEqual({ kind: "countdown", host: m.mia });
    const steps = await m.t.query(api.lobby.functions.nextSteps, { matchId: m.matchId });
    expect(steps!.timers).toEqual([{ event: "GO", dueAt: Date.now() + COUNTDOWN_MS }]);
    // Nobody joins a match that's counting down.
    expect(await m.t.mutation(api.lobby.functions.join, { matchId: m.matchId, name: "Late" })).toMatchObject({ status: "rejected", code: "NOT_ACCEPTED" });

    await advance(m.t, COUNTDOWN_MS);
    // The timer's step, and its links to every ready player, in one transaction.
    expect(await m.state()).toEqual({ kind: "in_progress", startedAt: Date.now() });
    expect(await m.seats(m.mia, ann)).toEqual(["playing", "playing"]);
  });

  test("hands back the typed player ID JOIN created, without a lookup", async () => {
    const m = await setup();
    const result = await m.t.mutation(api.lobby.functions.join, { matchId: m.matchId, name: "Ann" });
    expect(result).toMatchObject({ status: "done" });
    const ann = (result as { playerId: Id<"players"> }).playerId;
    expect(await m.t.run(async (ctx) => (await ctx.db.get("players", ann))!.name)).toBe("Ann");
    expect((await historyOf(m.t, "player", ann))[0]).toMatchObject({ event: "SEAT", from: "start", to: "joined", by: `match:${m.matchId}` });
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
    expect(await m.state()).toEqual({ kind: "waiting", host: ann });
    // Someone else leaving keeps the host.
    await m.leave(bo);
    expect(await m.state()).toEqual({ kind: "waiting", host: ann });
  });

  test("is abandoned when everyone leaves before it starts", async () => {
    const m = await setup();
    const ann = await m.join("Ann");
    await m.leave(m.mia);
    await m.leave(ann);
    expect(await m.state()).toEqual({ kind: "abandoned", abandonedAt: Date.now() });
  });
});

describe("the countdown", () => {
  test("is cancelled when someone leaves, and the host passes on if it was them", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS / 2);
    await m.leave(m.mia);
    // Back to waiting: leaving `countdown` cancelled its timer, so the match
    // never starts from it.
    expect(await m.state()).toEqual({ kind: "waiting", host: m.ann });
    await advance(m.t, COUNTDOWN_MS);
    expect((await m.state()).kind).toBe("waiting");
    expect(await m.seats(m.ann, m.bo)).toEqual(["ready", "ready"]);

    // The two left can start again, with a fresh 10 seconds.
    await m.start(m.ann);
    await advance(m.t, COUNTDOWN_MS);
    expect((await m.state()).kind).toBe("in_progress");
  });
});

describe("the match", () => {
  test("ends when one player is left, and the last one standing is told in the same step", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    const before = await m.state();

    // Others are still playing: the match notes it and changes nothing. A
    // stay-put step with nothing changed writes no row, only its history.
    expect(await m.leave(m.ann)).toMatchObject({
      status: "done",
      to: "left",
    });
    expect(await m.state()).toEqual(before);
    const [noted] = await historyOf(m.t, "match", m.matchId);
    expect(noted).toMatchObject({ event: "PLAYER_LEFT", from: "in_progress", to: "in_progress", by: `player:${m.ann}` });
    expect(noted.kind).toBe("step");

    const last = await m.leave(m.bo);
    expect(last).toMatchObject({
      status: "done",
      to: "left",
    });
    expect(await m.state()).toEqual({ kind: "finished", winner: m.mia, finishedAt: Date.now() });
    expect(await m.seats(m.mia, m.ann, m.bo)).toEqual(["won", "left", "left"]);
    // The winner's out of the match: `won` takes no LEAVE.
    expect(await m.leave(m.mia)).toMatchObject({ status: "rejected", code: "NOT_ACCEPTED" });
  });

  test("a plain send can't skip the winner: v2's stuck winner, re-checked", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    await m.leave(m.ann);
    // v2: `player.send` instead of the endpoint's `sendThen` skipped the
    // follow-up, so Mia stayed `playing` in a finished match, and her own
    // LEAVE threw LINK_REJECTED. Now WON is the finishing transition's
    // declared link, to the winner its state names, sent by the library.
    await m.t.run((ctx) => player.send(ctx, m.bo, { type: "LEAVE" }));
    expect((await m.state()).kind).toBe("finished");
    expect(await m.seats(m.mia)).toEqual(["won"]);
  });

  test("a match that refuses the news can't wedge the player who sent it", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    await m.leave(m.ann);
    // A WON link that finds nobody: Mia is left playing in a finished match,
    // the state v2 wedged.
    vi.spyOn(callbacks(match).links, "player.WON").mockReturnValueOnce([]);
    await m.leave(m.bo);
    expect(await m.seats(m.mia)).toEqual(["playing"]);
    // Her LEAVE: the finished match refuses PLAYER_LEFT, the link ignores it, and she leaves anyway.
    expect(await m.leave(m.mia)).toMatchObject({
      status: "done",
      to: "left",
    });
    expect(await m.seats(m.mia)).toEqual(["left"]);
    expect((await historyOf(m.t, "player", m.mia))[0]).toMatchObject({ event: "LEAVE", kind: "ignored", reasons: [expect.stringContaining("refused PLAYER_LEFT")] });
  });

  test("a missing parent cannot prevent a player from leaving", async () => {
    const m = await setup();
    await m.t.run(async (ctx) => match.purge(await asInternal(machines, ctx), m.matchId, { force: true }));
    expect(await m.leave(m.mia)).toMatchObject({ status: "done", to: "left" });
    expect((await historyOf(m.t, "player", m.mia))[0]).toMatchObject({ kind: "ignored", reasons: [expect.stringContaining("No matches row")] });
  });

  test("selecting ignore for an active match masks a broken winner and preserves only the leave", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    await m.leave(m.ann);
    // Reproduce a mechanical v5 port without the matchActive pattern.
    vi.spyOn(callbacks(player).guards, "matchActive").mockResolvedValueOnce(false);
    vi.spyOn(callbacks(match).effects, "finish").mockImplementationOnce(async () => ({ kind: "finished", winner: m.ann, finishedAt: Date.now() }));
    expect(await m.leave(m.bo)).toMatchObject({ status: "done", to: "left" });
    expect((await m.state()).kind).toBe("in_progress");
    expect(await m.seats(m.mia, m.bo)).toEqual(["playing", "left"]);
    expect((await historyOf(m.t, "player", m.bo))[0]).toMatchObject({ kind: "ignored", reasons: [expect.stringContaining("step sent WON")] });
  });

  test("an active match uses rollback so a broken WON still rolls back the leave", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    await m.leave(m.ann);
    // A finish that names Ann, who has left, as the winner: `left` refuses WON.
    vi.spyOn(callbacks(match).effects, "finish").mockImplementationOnce(async () => ({ kind: "finished", winner: m.ann, finishedAt: Date.now() }));
    expect(await codeOf(m.leave(m.bo))).toBe("LINK_REFUSED");
    // matchActive selects rollback. The isolated ignore fallback is only
    // for a finished or missing match, so this bug stays visible.
    expect((await m.state()).kind).toBe("in_progress");
    expect(await m.seats(m.mia, m.bo)).toEqual(["playing", "playing"]);
    expect((await m.leave(m.bo)).status).toBe("done");
    expect(await m.seats(m.mia)).toEqual(["won"]);
  });

  test("SEAT, MATCH_STARTED and WON come only from the match: no caller can send them", async () => {
    const m = await countingDown();
    for (const type of ["MATCH_STARTED", "WON"] as const) {
      expect(await codeOf(m.t.run((ctx) => player.send(ctx, m.ann, { type } as never)))).toBe("INVALID_EVENT");
      expect(await codeOf(m.t.run((ctx) => player.send(ctx, m.ann, { type } as never)))).toBe("INVALID_EVENT");
    }
    // Nor can anyone seat a player in a match without the match's JOIN (and its hasRoom).
    expect(await codeOf(m.t.run((ctx) => player.create(ctx, { matchId: m.matchId, name: "Gatecrasher" }, { type: "SEAT" } as never)))).toBe(
      "INVALID_EVENT",
    );
    expect(await m.seats(m.ann)).toEqual(["ready"]);
  });

  test("a wrong-table link target is LINK_TARGET even with ignore", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    vi.spyOn(callbacks(player).guards, "matchActive").mockResolvedValueOnce(false);
    vi.spyOn(callbacks(player).links, "match.PLAYER_LEFT").mockReturnValueOnce(m.mia);
    expect(await codeOf(m.leave(m.ann))).toBe("LINK_TARGET");
    expect(await m.seats(m.ann)).toEqual(["playing"]);
  });

  test("catching a machine error in a public mutation cannot commit a partial leave", async () => {
    const m = await countingDown();
    await advance(m.t, COUNTDOWN_MS);
    await m.leave(m.ann);
    vi.spyOn(callbacks(match).effects, "finish").mockImplementationOnce(async () => ({ kind: "finished", winner: m.ann, finishedAt: Date.now() }));
    const caught = makeFunctionReference<"mutation", { id: Id<"players"> }>("writes.fixture:caughtLeave");
    expect(await codeOf(m.t.mutation(caught, { id: m.bo }))).toBe("LINK_REFUSED");
    expect(await m.seats(m.bo, m.mia)).toEqual(["playing", "playing"]);
    expect((await m.t.run((ctx) => ctx.db.get("players", m.bo)))!.name).toBe("Bo");
    expect((await m.state()).kind).toBe("in_progress");
  });

  test("an agent's shortcut, handing the host over by writing the state, is refused", async () => {
    const m = await setup();
    const ann = await m.join("Ann");
    expect(await codeOf(m.t.mutation(patch, { table: "matches", id: m.matchId, value: { state: { kind: "waiting", host: ann } } }))).toBe(
      "STATE_WRITE_OUTSIDE_MACHINE",
    );
    // A player's state too.
    expect(await codeOf(m.t.mutation(patch, { table: "players", id: ann, value: { state: { kind: "ready" } } }))).toBe("STATE_WRITE_OUTSIDE_MACHINE");
  });
});

test.each(["deliver", "rearm", "overdue", "prune"] as const)("a public mutation cannot run the %s operator", async (operation) => {
  const t = initConvexTest();
  const operator = makeFunctionReference<"mutation", { operation: typeof operation }>("writes.fixture:publicOperator");
  expect(await codeOf(t.mutation(operator, { operation }))).toBe("INTERNAL_ONLY");
});
