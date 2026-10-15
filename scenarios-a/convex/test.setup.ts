/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import historySchema from "../../convex/history/schema";
import schema from "./schema";

// Multiple dots in the file name, so the Convex bundler skips this file.
// The history component is the root's, re-exported in ./history.
export const modules = import.meta.glob(["./**/*.*s", "!./history/**"]);
export const historyModules = import.meta.glob("./history/**/*.*s");

export function initConvexTest() {
  const t = convexTest(schema, modules);
  t.registerComponent("machineHistory", historySchema, historyModules);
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
