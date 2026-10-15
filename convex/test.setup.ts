/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import fixtureSchema from "./fixtures/schema.fixture";
import storeSchema from "./machineStore/schema";

// Multiple dots in the name, so the Convex bundler skips this file, as it
// skips ./fixtures. The schema is the app's tables plus the fixtures'.
export const modules = import.meta.glob(["./**/*.*s", "!./machineStore/**"]);
export const storeModules = import.meta.glob("./machineStore/**/*.*s");

export function initConvexTest() {
  const t = convexTest(fixtureSchema, modules);
  t.registerComponent("machineStore", storeSchema, storeModules);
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
