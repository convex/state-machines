/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { vi } from "vitest";
import schema from "./schema";
import { machines } from "./machines";

// Multiple dots in the file name, so the Convex bundler skips this file. No
// component to register: the library's tables are in the app's schema.
export const modules = import.meta.glob("./**/*.*s");

export const initConvexTest = () => convexTest(schema, modules);
export type Test = ReturnType<typeof initConvexTest>;

// Moves fake time on by `ms`, jumping from one due job to the next so a
// three-day wait doesn't take three days of 50 ms steps. Each job runs at its
// own due time, so what it schedules is due from then.
export async function advance(t: Test, ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    await settle(t);
    const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const due = jobs.filter((job) => job.state.kind === "pending").map((job) => job.scheduledTime);
    const next = Math.min(...due);
    if (!(next <= until)) break;
    vi.advanceTimersByTime(Math.max(0, next - Date.now()));
  }
  vi.advanceTimersByTime(Math.max(0, until - Date.now()));
  await settle(t);
}

async function settle(t: Test) {
  for (let hop = 0; hop < 6; hop++) {
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();
  }
}

/** A ConvexError's code, "ok", or another error's message. */
export async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (caught) {
    if (caught instanceof ConvexError) return (caught.data as { code: string }).code;
    return caught instanceof Error ? caught.message : String(caught);
  }
}

/** A machine's history, from the library's machineHistory table, newest first. */
export async function historyOf(t: Test, machine: string, subject: string) {
  return await t.run((ctx) =>
    ctx.db
      .query("machineHistory")
      .withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", subject))
      .order("desc")
      .collect(),
  );
}

/** A row's pending timers, from the library's machineTimers table. */
export async function timersOf(t: Test, machine: string, subject: string) {
  const rows = await t.run((ctx) =>
    ctx.db
      .query("machineTimers")
      .withIndex("by_subject", (q) => q.eq("subject", subject).eq("machine", machine))
      .collect(),
  );
  return rows.map(({ event, dueAt }) => ({ event, dueAt }));
}

/** A scheduled job's state: "pending", "failed", "success", "canceled". */
export async function jobOf(t: Test, machine: string, subject: string, event: string) {
  return await t.run(async (ctx) => {
    const timer = await ctx.db
      .query("machineTimers")
      .withIndex("by_subject", (q) => q.eq("subject", subject).eq("machine", machine).eq("event", event))
      .unique();
    return timer ? (await ctx.db.system.get(timer.job))?.state.kind : "none";
  });
}

// For direct library tests only. Endpoint boundary tests use the actual
// public/internal builders, so this helper cannot mask missing branding.
export function internalCtx(ctx: Parameters<typeof machines.internal.input>[0]) {
  return { ...ctx, ...machines.internal.input(ctx).ctx };
}
