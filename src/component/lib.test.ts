/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import schema from "./schema.js";

// The component on its own: what the library records, and how it reads and
// prunes it. The library's tests cover it from an app's side.
const modules = import.meta.glob("./**/*.*s");
const fact = (event: string, subject = "row1") => ({ machine: "order", subject, kind: "step" as const, event, from: "a", to: "b", by: "server", reasons: [] });
const page = (t: ReturnType<typeof convexTest>, options: { order?: "asc" | "desc"; cursor?: string | null } = {}) =>
  t.query(api.lib.list, { machine: "order", subject: "row1", order: options.order, paginationOpts: { numItems: 2, cursor: options.cursor ?? null } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("history", () => {
  test("record keeps a row's facts in order, and list pages through them, either way", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.lib.record, { facts: [fact("ONE"), fact("TWO"), fact("ELSEWHERE", "row2"), fact("THREE")] });
    const first = await page(t);
    expect(first.page.map((entry) => entry.event)).toEqual(["ONE", "TWO"]);
    expect(first.isDone).toBe(false);
    const rest = await page(t, { cursor: first.continueCursor });
    expect(rest.page.map((entry) => entry.event)).toEqual(["THREE"]);
    expect(rest.isDone).toBe(true);
    expect((await page(t, { order: "desc" })).page.map((entry) => entry.event)).toEqual(["THREE", "TWO"]);
    expect(first.page[0]).toEqual({ kind: "step", event: "ONE", from: "a", to: "b", by: "server", reasons: [], at: expect.any(Number) });
  });

  // README.md tells apps to page history with convex-helpers' usePaginatedQuery, which re-runs a loaded page with its `endCursor`.
  test("a re-run first page keeps every row only when it's given its endCursor", async () => {
    const t = convexTest(schema, modules);
    const read = async (paginationOpts: { numItems: number; cursor: string | null; endCursor?: string }) =>
      (await t.query(api.lib.list, { machine: "order", subject: "row1", order: "desc", paginationOpts })).page.map((entry) => entry.event);
    await t.mutation(api.lib.record, { facts: [fact("ONE"), fact("TWO"), fact("THREE")] });
    const { continueCursor } = await page(t, { order: "desc" });
    await t.mutation(api.lib.record, { facts: [fact("FOUR")] });
    expect(await read({ numItems: 2, cursor: continueCursor })).toEqual(["ONE"]);
    // Without it, TWO falls between the two pages.
    expect(await read({ numItems: 2, cursor: null })).toEqual(["FOUR", "THREE"]);
    expect(await read({ numItems: 2, cursor: null, endCursor: continueCursor })).toEqual(["FOUR", "THREE", "TWO"]);
  });

  test("prune deletes what was recorded before `before`, and keeps the rest", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.lib.record, { facts: [fact("OLD"), fact("OLDER")] });
    vi.advanceTimersByTime(1_000);
    const before = Date.now();
    await t.mutation(api.lib.record, { facts: [fact("NEW")] });
    expect(await t.mutation(api.lib.prune, { before })).toEqual({ deleted: 2, more: false });
    expect((await page(t)).page.map((entry) => entry.event)).toEqual(["NEW"]);
  });

  test("prune refuses a NaN `before`, which sorts above every time, and keeps every row", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.lib.record, { facts: [fact("ONE"), fact("TWO")] });
    await expect(t.mutation(api.lib.prune, { before: Date.parse("not a date") })).rejects.toThrow("`before` is NaN");
    expect((await page(t)).page.map((entry) => entry.event)).toEqual(["ONE", "TWO"]);
  });
});

describe("timer failures", () => {
  const fail = (t: ReturnType<typeof convexTest>, machine: string, count: number) =>
    t.run(async (ctx) => {
      for (let index = 0; index < count; index++) await ctx.db.insert("failures", { machine, subject: `row${index}`, state: "idle", event: "DUE", dueAt: 1, error: "down", attempts: 1, retryAt: 1e12 });
    });

  test("retryTimers clears 1,000 a call and says when more may match, as prune does", async () => {
    const t = convexTest(schema, modules);
    await fail(t, "order", 1_001);
    expect(await t.mutation(api.lib.retryTimers, { machine: "order" })).toEqual({ retried: 1_000, more: true });
    expect(await t.mutation(api.lib.retryTimers, { machine: "order" })).toEqual({ retried: 1, more: false });
    expect(await t.run((ctx) => ctx.db.query("failures").collect())).toEqual([]);
  });
});
