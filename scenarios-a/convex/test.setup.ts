/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import schema from "./schema";
import type { MutationCtx } from "./functions";
import { machines } from "./machines";
import type { InternalCtx } from "../../convex/lib/machine";

// Multiple dots in the file name, so the Convex bundler skips this file.
export const modules = import.meta.glob("./**/*.*s");

export const initConvexTest = () => convexTest(schema, modules);
export type Test = ReturnType<typeof initConvexTest>;

// Moves fake time on by `ms`, letting everything due on the way run. A
// timer's delivery can schedule an action, and the action a mutation that
// arms the next timer, so time moves in steps and each step runs until it
// settles. `step` is the grain: 50 ms for seconds, more for days.
export async function advance(t: Test, ms: number, step = Math.max(50, Math.floor(ms / 400))) {
  const until = Date.now() + ms;
  for (;;) {
    for (let hop = 0; hop < 4; hop++) {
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

/** The ID of a row a create made, or an error saying why it wasn't made. */
export async function created<R>(result: Promise<R>) {
  const done = (await result) as { status: string; id?: unknown };
  if (done.status !== "done") throw new Error(`Not created: ${JSON.stringify(done)}`);
  return done.id as R extends { id: infer Id } ? Id : never;
}

/** A machine's pending timers, from the library's machineTimers table. */
export const timersOf = (t: Test, machine: string, subject: string) =>
  t.run((ctx) =>
    ctx.db
      .query("machineTimers")
      .withIndex("by_subject", (q) => q.eq("subject", subject).eq("machine", machine))
      .collect(),
  );
/** A machine's steps for one row, oldest first, from the library's machineHistory table. */
export const historyOf = (t: Test, machine: string, subject: string) =>
  t.run((ctx) =>
    ctx.db
      .query("machineHistory")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
      .collect(),
  );

/** Runs through the catalog's internal builder, including its error rethrow. */
export async function throughInternal<Ctx extends object, R>(
  catalog: { internalMutation: unknown },
  ctx: Ctx,
  handler: (ctx: Ctx & InternalCtx) => Promise<R>,
) {
  // Convex exposes _handler at runtime; its published type omits this test hook.
  const fn = (catalog.internalMutation as (fn: object) => { _handler: (ctx: Ctx, args: object) => Promise<R> })({ args: {}, handler });
  return await fn._handler(ctx, {});
}
export const asInternal = <Ctx extends object>(catalog: { internalMutation: unknown }, ctx: Ctx) =>
  throughInternal(catalog, ctx, async (inner) => inner);

/** Exercise the real internal builder, including its error rethrow. */
export const internalRun = <R>(t: Pick<Test, "mutation">, handler: (ctx: MutationCtx & InternalCtx) => Promise<R>) =>
  t.mutation((ctx) => throughInternal(machines, ctx, (inner) => handler(inner as unknown as MutationCtx & InternalCtx)));
