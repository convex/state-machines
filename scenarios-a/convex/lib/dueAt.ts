import {
  makeFunctionReference,
  type GenericDataModel,
  type GenericDatabaseWriter,
  type GenericMutationCtx,
} from "convex/server";
import type { MachineTimer, TimerArgs, TimerResult } from "../../../convex/lib/machine";

// A local workaround, not part of the library: timers due at a time that's
// in the state's own data.
//
// The library arms a state's timer at a fixed `after.ms` from entering it.
// Three of these scenarios need the delay to come from the state instead: a
// pause until the date the customer picked, a backoff that grows with each
// attempt, an SLA clock that starts again with what was left. Each such state
// keeps its due time in its data (`resumeAt`, `retryAt`, `dueAt`), registers
// that field here, and `align` moves the timer the library armed to that
// time, just after the step, in the same transaction.
//
// The library change this stands in for: `after: { at: "resumeAt", to: ... }`,
// a due time read from a field of the state's data.
//
// It reaches into the library's bookkeeping (the raw db behind the write
// guard, the timer mutation's args), and it only runs where it's called: the
// endpoints call `align` after each send, and convex/timers.ts after each
// timer's step. A send that skips it leaves the timer at `after.ms`.

type AnyMachine = { id: string; table: string; field: string | undefined };
type Loose = Record<string, unknown>;
type Ctx = Pick<GenericMutationCtx<GenericDataModel>, "scheduler"> & { db: object };
type Target = { machine: string; id: string };

const fields = new Map<string, { machine: AnyMachine; states: Record<string, string> }>();
const fire = makeFunctionReference<"mutation", TimerArgs>("timers:fire");
const RAW_DB = Symbol.for("convex-native-v2.rawDb");

/** States of `machine` whose timer is due at the time in one of their data fields. */
export function dueAt<M extends AnyMachine & { "~types": { state: unknown } }>(
  machine: M,
  states: DueFields<M["~types"]["state"]>,
) {
  fields.set(machine.id, { machine, states: states as Record<string, string> });
}
type DueFields<U> = {
  [S in U extends { status: infer K extends string; timer: MachineTimer } ? K : never]?: {
    [F in keyof Extract<U, { status: S }>]: Extract<U, { status: S }>[F] extends number
      ? F
      : never;
  }[keyof Extract<U, { status: S }>] &
    string;
};

/**
 * After a step: for the row it moved and every row its links moved, moves a
 * timer to its state's due time if the library armed it somewhere else.
 */
export async function align(ctx: Ctx, subject: Target, result: TimerResult) {
  if (result.status !== "transitioned") return;
  const db = ((ctx.db as Loose)[RAW_DB as unknown as string] ?? ctx.db) as GenericDatabaseWriter<GenericDataModel>;
  for (const target of [subject, ...result.sent]) {
    const entry = fields.get(target.machine);
    if (!entry) continue;
    const { table, field } = entry.machine;
    const row = (await db.get(table as never, target.id as never)) as Loose | null;
    const state = (field ? row?.[field] : row) as (Loose & { status: string; timer?: MachineTimer }) | undefined;
    const key = state && entry.states[state.status];
    const timer = state?.timer;
    // Only a fresh timer: a delivery that's retrying or stuck is the library's.
    if (!state || !key || !timer || timer.stuck || timer.attempt !== 0) continue;
    const due = state[key] as number;
    if (timer.dueAt === due) continue;
    if (timer.job) {
      const job = await db.system.get("_scheduled_functions", timer.job);
      if (job?.state.kind === "pending") await ctx.scheduler.cancel(timer.job);
    }
    const job = await ctx.scheduler.runAt(due, fire, {
      machine: target.machine,
      id: target.id,
      dueAt: due,
      attempt: 0,
    });
    const moved = { ...timer, job, dueAt: due };
    await db.patch(table as never, target.id as never, (field
      ? { [field]: { ...state, timer: moved } }
      : { timer: moved }) as never);
  }
}
