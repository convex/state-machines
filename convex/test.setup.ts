/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import fixtureSchema from "./fixtures/schema.fixture";
import schema from "./schema";

// Multiple dots in the name, so the Convex bundler skips this file, as it
// skips ./fixtures. Let's Build It's tests run on the app's schema, and the
// library's on the fixtures' (which has the library's tables too).
export const modules = import.meta.glob("./**/*.*s");

export const initConvexTest = () => convexTest(schema, modules);
export const initFixtureTest = () => convexTest(fixtureSchema, modules);

/**
 * A test's ctx as the app's internalMutation gives it to a handler: the
 * guarded db and the internal brand, from the catalog's own `internal`
 * customization. It's how tests send `server` events and purge.
 */
export function asInternal<Ctx extends object, Added extends object>(catalog: { internal: { input: (ctx: never) => { ctx: Added } } }, ctx: Ctx) {
  return { ...ctx, ...catalog.internal.input(ctx as never).ctx } as Omit<Ctx, keyof Added> & Added;
}

// Moves fake time on by `ms`, letting everything due on the way run. A
// delivery can arm the next state's timer, so time moves in small steps and
// each step runs until it settles.
export async function advance(t: { finishInProgressScheduledFunctions(): Promise<void> }, ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    for (let hop = 0; hop < 3; hop++) {
      vi.advanceTimersByTime(0);
      await t.finishInProgressScheduledFunctions();
    }
    if (Date.now() >= until) return;
    vi.advanceTimersByTime(Math.min(STEP_MS, until - Date.now()));
  }
}
const STEP_MS = 50;
