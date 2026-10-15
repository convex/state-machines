import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { guardFixtureWrites, lampColor, lampPower, ticket } from "./fixtures/shapes.fixture";
import { initConvexTest } from "./test.setup";

// The two other ways to hold machines, on the fixture tables
// (fixtures/schema.fixture.ts): two machines on one row, one union field
// each, and a row that is itself the union.

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("two machines on one row", () => {
  test("each steps on its own field, and create starts both", async () => {
    const t = initConvexTest();
    const lamp = await t.run((ctx) => lampPower.create(ctx, { name: "Desk lamp" }));
    const row = () => t.run(async (ctx) => (await ctx.db.get("lamps", lamp))!);
    expect(await row()).toMatchObject({ power: { status: "off" }, color: { status: "white" } });

    await t.run((ctx) => lampPower.send(ctx, lamp, { type: "TURN_ON" }));
    await t.run((ctx) => lampColor.send(ctx, lamp, { type: "PAINT", hue: 120 }));
    expect(await row()).toMatchObject({
      power: { status: "on", since: expect.any(Number) },
      color: { status: "colored", hue: 120 },
    });
    await t.run((ctx) => lampPower.send(ctx, lamp, { type: "TURN_OFF" }));
    // The power machine's step left the color machine's field alone.
    expect(await row()).toMatchObject({ power: { status: "off" }, color: { status: "colored", hue: 120 } });
    expect(lampPower.manifest.states.map((state) => state.id)).toEqual(["off", "on"]);
    expect(lampColor.manifest.states.map((state) => state.id)).toEqual(["white", "colored"]);
  });
});

describe("a row that is the union", () => {
  test("a step keeps the shared fields and swaps the state's own", async () => {
    const t = initConvexTest();
    const id = await t.run((ctx) => ticket.create(ctx, { title: "Lasers are too loud" }, { openedBy: "Mia" }));
    const row = () =>
      t.run(async (ctx) => {
        const { _id, _creationTime, ...rest } = (await ctx.db.get("tickets", id))!;
        void _id;
        void _creationTime;
        return rest;
      });
    expect(await row()).toEqual({ status: "open", title: "Lasers are too loud", rev: 0, openedBy: "Mia" });
    await t.run((ctx) => ticket.send(ctx, id, { type: "CLOSE", resolution: "Turned them down" }));
    expect(await row()).toEqual({
      status: "closed",
      title: "Lasers are too loud",
      rev: 1,
      resolution: "Turned them down",
    });
    await t.run((ctx) => ticket.send(ctx, id, { type: "REOPEN", by: "Dad" }));
    expect(await row()).toEqual({ status: "open", title: "Lasers are too loud", rev: 2, openedBy: "Dad" });
    // The manifest read the states, and each state's own data, off the validator.
    expect(ticket.manifest.states.map((state) => [state.id, state.data])).toEqual([
      ["open", ["openedBy"]],
      ["closed", ["resolution"]],
    ]);
  });

  test("the guard leaves the shared fields to the app, and the rest to the machine", async () => {
    const t = initConvexTest();
    const id = await t.run((ctx) => ticket.create(ctx, { title: "Too loud" }, { openedBy: "Mia" }));
    const attempt = (value: Record<string, unknown>) =>
      t
        .run(async (ctx) => {
          await (guardFixtureWrites(ctx.db).patch as (...args: unknown[]) => Promise<void>)("tickets", id, value);
          return "ok";
        })
        .catch((error: ConvexError<{ code: string }>) => error.data.code);
    expect(await attempt({ title: "Lasers are too loud" })).toBe("ok");
    expect(await attempt({ status: "closed" })).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await attempt({ openedBy: "Dad" })).toBe("STATE_WRITE_OUTSIDE_MACHINE");
    expect(await attempt({ rev: 7 })).toBe("STATE_WRITE_OUTSIDE_MACHINE");
  });
});
