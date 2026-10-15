/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { vi } from "vitest";
import historySchema from "./history/schema";
import schema from "./schema";

// Multiple dots in the file name, so the Convex bundler skips this file.
export const modules = import.meta.glob(["./**/*.*s", "!./history/**"]);
export const historyModules = import.meta.glob("./history/**/*.*s");

export function initConvexTest() {
  const t = convexTest(schema, modules);
  t.registerComponent("machineHistory", historySchema, historyModules);
  return t;
}
export type Test = ReturnType<typeof initConvexTest>;

// Moves fake time on by `ms`, jumping from one due job to the next so a
// three-day wait doesn't take three days of 50 ms steps. Each job runs at its
// own due time (a timer's delivery and its sub-transaction settle before the
// clock moves again), so what it schedules is due from then.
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
