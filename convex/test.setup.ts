/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import historySchema from "./history/schema";
import fixtureSchema from "./fixtures/schema.fixture";

// Multiple dots in the file name, so the Convex bundler skips this file, as
// it skips ./fixtures. The schema is the app's tables plus the fixtures'
// test-only ones (a row with two machines, and a row that is a union).
export const modules = import.meta.glob(["./**/*.*s", "!./history/**"]);
export const historyModules = import.meta.glob("./history/**/*.*s");

export function initConvexTest() {
  const t = convexTest(fixtureSchema, modules);
  t.registerComponent("machineHistory", historySchema, historyModules);
  return t;
}

// Moves fake time on by `ms`, letting everything due on the way run. A
// timer's delivery and its sub-transaction are separate hops, so time moves
// in small steps and each step runs until it settles.
export async function advance(t: ReturnType<typeof initConvexTest>, ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    for (let hop = 0; hop < 6; hop++) {
      vi.advanceTimersByTime(0);
      await t.finishInProgressScheduledFunctions();
    }
    if (Date.now() >= until) return;
    vi.advanceTimersByTime(Math.min(STEP_MS, until - Date.now()));
  }
}
const STEP_MS = 50;
