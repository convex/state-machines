/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import fixtureSchema from "./fixtures/schema.fixture";
import type { InternalCtx } from "./lib/machine";
import schema from "./schema";

// Multiple dots in the name, so the Convex bundler skips this file, as it
// skips ./fixtures. Let's Build It's tests run on the app's schema, and the
// library's on the fixtures' (which has the library's tables too).
export const modules = import.meta.glob("./**/*.*s");

export const initConvexTest = () => convexTest(schema, modules);
export const initFixtureTest = () => convexTest(fixtureSchema, modules);

/**
 * Runs `handler` as Convex runs the body of a function built with the
 * catalog's internalMutation: the guarded db, the internal brand, and the
 * builder's check when it returns. The catalog keeps the brand inside its
 * builders, so this is the tests' way in: the builder's own handler, which a
 * registered function keeps as `_handler` (convex-test calls it so too).
 */
export async function throughInternal<Ctx extends object, R>(catalog: { internalMutation: unknown }, ctx: Ctx, handler: (ctx: Ctx & InternalCtx) => Promise<R>) {
  const fn = (catalog.internalMutation as (fn: object) => { _handler: (ctx: Ctx, args: object) => Promise<R> })({ args: {}, handler });
  return await fn._handler(ctx, {});
}
/** A test's ctx as the app's internalMutation gives it to a handler: how tests send `server` events and purge. */
export const asInternal = <Ctx extends object>(catalog: { internalMutation: unknown }, ctx: Ctx) => throughInternal(catalog, ctx, async (inner) => inner);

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
