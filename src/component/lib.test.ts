/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api.js";
import schema from "./schema.js";

// The component on its own: what the library records, and how it reads and
// prunes it. The library's tests cover it from an app's side.
const modules = import.meta.glob("./**/*.*s");
const fact = (event: string, subject = "row1", machine = "order") => ({ machine, subject, kind: "step" as const, event, from: "a", to: "b", by: "server", reasons: [] });
const listAll = async (t: ReturnType<typeof convexTest>, machine: string, subject: string) => {
  const fetchPage = (cursor: string | null) => t.query(api.lib.list, { machine, subject, paginationOpts: { numItems: 1000, cursor } });
  let res = await fetchPage(null);
  const entries = [...res.page];
  while (!res.isDone) {
    res = await fetchPage(res.continueCursor);
    entries.push(...res.page);
  }
  return entries;
};
const allFailures = async (t: ReturnType<typeof convexTest>) => {
  const fetchPage = (cursor: string | null) => t.query(api.lib.failingTimers, { paginationOpts: { numItems: 1000, cursor } });
  let res = await fetchPage(null);
  const rows = [...res.page];
  while (!res.isDone) {
    res = await fetchPage(res.continueCursor);
    rows.push(...res.page);
  }
  return rows;
};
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

describe("deleteSubjectHistory", () => {
  const failTimer = (t: ReturnType<typeof convexTest>, machine: string, subject: string, state: string, event: string) =>
    t.mutation(api.lib.timerFailed, { machine, subject, state, event, dueAt: Date.now(), error: "boom" });

  test("deletes history and timer failures only for the requested (machine, subject) pairs", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.lib.record, {
      facts: [
        fact("A1", "row1", "order"),
        fact("A2", "row1", "order"),
        fact("B1", "row2", "order"),
        fact("C1", "row1", "shipment"),
      ],
    });
    await failTimer(t, "order", "row1", "pending", "EXPIRE");
    await failTimer(t, "order", "row1", "pending", "REMIND");
    await failTimer(t, "order", "row2", "pending", "EXPIRE");
    await failTimer(t, "shipment", "row1", "transit", "LATE");

    const result = await t.mutation(api.lib.deleteSubjectHistory, {
      subjects: [
        { machine: "order", subject: "row1" },
        { machine: "order", subject: "row1" }, // duplicate pair is deduplicated cleanly
      ],
    });
    expect(result).toEqual({ deletedHistory: 2, deletedFailures: 2, more: false });
    expect(await listAll(t, "order", "row1")).toEqual([]);
    expect((await listAll(t, "order", "row2")).map((e) => e.event)).toEqual(["B1"]);
    expect((await listAll(t, "shipment", "row1")).map((e) => e.event)).toEqual(["C1"]);
    expect((await allFailures(t)).map((f) => `${f.machine}:${f.subject}:${f.event}`).sort()).toEqual([
      "order:row2:EXPIRE",
      "shipment:row1:LATE",
    ]);
  });

  test("respects limit budget with exact `more` detection across history, failures, and subjects", async () => {
    const t = convexTest(schema, modules);
    // Exact history match with nothing left -> more: false (no false positive).
    await t.mutation(api.lib.record, { facts: [fact("E1", "exact"), fact("E2", "exact"), fact("E3", "exact")] });
    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "exact" }], limit: 3 })).toEqual({
      deletedHistory: 3,
      deletedFailures: 0,
      more: false,
    });

    // History fills budget while a failure remains on the same subject -> more: true.
    await t.mutation(api.lib.record, { facts: [fact("F1", "mixed"), fact("F2", "mixed")] });
    await failTimer(t, "order", "mixed", "open", "DUE");
    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "mixed" }], limit: 2 })).toEqual({
      deletedHistory: 2,
      deletedFailures: 0,
      more: true,
    });
    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "mixed" }], limit: 2 })).toEqual({
      deletedHistory: 0,
      deletedFailures: 1,
      more: false,
    });

    // Budget hits 0 at end of first subject: second subject empty -> more: false; second subject non-empty -> more: true.
    await t.mutation(api.lib.record, { facts: [fact("S1", "s1"), fact("S2", "s1")] });
    await failTimer(t, "order", "s1", "open", "DUE");
    expect(
      await t.mutation(api.lib.deleteSubjectHistory, {
        subjects: [
          { machine: "order", subject: "s1" },
          { machine: "order", subject: "sEmpty" },
        ],
        limit: 3,
      }),
    ).toEqual({ deletedHistory: 2, deletedFailures: 1, more: false });

    await t.mutation(api.lib.record, { facts: [fact("S1", "s2"), fact("S2", "s2"), fact("S3", "s3")] });
    await failTimer(t, "order", "s2", "open", "DUE");
    expect(
      await t.mutation(api.lib.deleteSubjectHistory, {
        subjects: [
          { machine: "order", subject: "s2" },
          { machine: "order", subject: "s3" },
        ],
        limit: 3,
      }),
    ).toEqual({ deletedHistory: 2, deletedFailures: 1, more: true });
    expect(
      await t.mutation(api.lib.deleteSubjectHistory, {
        subjects: [
          { machine: "order", subject: "s2" },
          { machine: "order", subject: "s3" },
        ],
        limit: 3,
      }),
    ).toEqual({ deletedHistory: 1, deletedFailures: 0, more: false });
  });

  test("defaults limit to 500 and loops cleanly past 500 rows", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.lib.record, { facts: Array.from({ length: 501 }, (_, i) => fact(`E${i}`, "big")) });
    await failTimer(t, "order", "big", "open", "DUE");

    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "big" }] })).toEqual({
      deletedHistory: 500,
      deletedFailures: 0,
      more: true,
    });
    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "big" }] })).toEqual({
      deletedHistory: 1,
      deletedFailures: 1,
      more: false,
    });
    expect(await listAll(t, "order", "big")).toEqual([]);
    expect(await allFailures(t)).toEqual([]);
  });

  test("rejects invalid limits without deleting anything", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.lib.record, { facts: [fact("KEEP")] });
    await failTimer(t, "order", "row1", "open", "DUE");
    for (const limit of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(
        t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "row1" }], limit }),
      ).rejects.toThrow("limit");
    }
    expect(await listAll(t, "order", "row1")).toHaveLength(1);
    expect(await allFailures(t)).toHaveLength(1);
  });

  test("is idempotent and handles empty subjects cleanly", async () => {
    const t = convexTest(schema, modules);
    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [] })).toEqual({
      deletedHistory: 0,
      deletedFailures: 0,
      more: false,
    });
    expect(await t.mutation(api.lib.deleteSubjectHistory, { subjects: [{ machine: "order", subject: "missing" }] })).toEqual({
      deletedHistory: 0,
      deletedFailures: 0,
      more: false,
    });
  });
});
