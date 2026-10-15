/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import { components } from "./_generated/api";
import storeSchema from "../../convex/machineStore/schema";
import schema from "./schema";

// Multiple dots in the file name, so the Convex bundler skips this file.
// The machineStore component is the root's, re-exported in ./machineStore.
export const modules = import.meta.glob(["./**/*.*s", "!./machineStore/**"]);
export const storeModules = import.meta.glob("./machineStore/**/*.*s");

export function initConvexTest() {
  const t = convexTest(schema, modules);
  t.registerComponent("machineStore", storeSchema, storeModules);
  return t;
}
export type Test = ReturnType<typeof initConvexTest>;

// Moves fake time on by `ms`, letting everything due on the way run. A
// timer's delivery and its sub-transaction are separate hops, and an effect's
// scheduled action is another, so time moves in steps and each step runs
// until it settles. `step` is the grain: 50 ms for seconds, more for days.
export async function advance(t: Test, ms: number, step = Math.max(50, Math.floor(ms / 400))) {
  const until = Date.now() + ms;
  for (;;) {
    for (let hop = 0; hop < 6; hop++) {
      vi.advanceTimersByTime(0);
      await t.finishInProgressScheduledFunctions();
    }
    if (Date.now() >= until) return;
    vi.advanceTimersByTime(Math.min(step, until - Date.now()));
  }
}

/** A ConvexError's data, or any other error's message. */
export async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (caught) {
    const data = (caught as { data?: unknown }).data;
    if (data !== undefined) return data as Record<string, unknown>;
    return caught instanceof Error ? caught.message : String(caught);
  }
  return "no error";
}

/** A machine's pending timers, from the machineStore component. */
export const timersOf = (t: Test, machine: string, subject: string) =>
  t.run((ctx) => ctx.runQuery(components.machineStore.timers.list, { machine, subject }));
/** A machine's steps for one row, oldest first. */
export const historyOf = async (t: Test, machine: string, subject: string) =>
  (
    await t.run((ctx) =>
      ctx.runQuery(components.machineStore.history.list, { machine, subject, paginationOpts: { numItems: 500, cursor: null } }),
    )
  ).page.reverse();
