/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { vi } from "vitest";
import { components } from "./_generated/api";
import storeSchema from "./machineStore/schema";
import { serverCtx } from "./machines";
import schema from "./schema";

// Multiple dots in the file name, so the Convex bundler skips this file.
export const modules = import.meta.glob(["./**/*.*s", "!./machineStore/**"]);
export const storeModules = import.meta.glob("./machineStore/**/*.*s");

export function initConvexTest() {
  const t = convexTest(schema, modules);
  t.registerComponent("machineStore", storeSchema, storeModules);
  return t;
}
export type Test = ReturnType<typeof initConvexTest>;

/** A ctx as the app's internalMutation would give it: allowed to send server events. */
export const asServer = <Ctx extends { db: unknown }>(ctx: Ctx) => ({ ...ctx, ...serverCtx(ctx) });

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

/** A machine's history in the machineStore component, newest first. */
export async function historyOf(t: Test, machine: string, subject: string) {
  return (
    await t.run((ctx) =>
      ctx.runQuery(components.machineStore.history.list, { machine, subject, paginationOpts: { numItems: 50, cursor: null } }),
    )
  ).page;
}
