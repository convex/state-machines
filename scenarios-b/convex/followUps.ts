import type { GenericDatabaseReader, GenericMutationCtx } from "convex/server";
import type { SendResult, TimerResult } from "../../convex/lib/machine";
import type { DataModel } from "./_generated/dataModel";

// A local workaround, not part of the library. A declared `sends` reads its
// target's ID off the sender's row as it was before the step, so a step can't
// tell a row it has to find (the first booking on a waitlist), a row its
// effect just chose (a match's winner) or every child (each player when a
// match starts). An effect can't send either (UNDECLARED_SEND).
//
// So a follow-up runs after a step enters one of its states, in the same
// transaction, outside the step, and sends ordinary caller events. The
// machine at the other end guards them, so a follow-up that's wrong, or an
// app that sends the same event by hand, can't break its rules.
//
// It only runs where it's wired in: `sendThen` in endpoints, and the timer
// mutation (timers.ts). A plain `machine.send` skips it, which is the cost,
// and the guards don't cover that: the tests show a freed place nobody's
// offered, and a winner left playing in a finished match who can't leave.
// The library change it stands in for is a `sends` whose target a named,
// read-only finder returns (one ID, a list, or none), resolved after the step.

/** Reads, and sends through the machines (which write through the db underneath). */
export type FollowUpCtx = Omit<GenericMutationCtx<DataModel>, "db"> & {
  db: GenericDatabaseReader<DataModel>;
};
type FollowUp = (ctx: FollowUpCtx, id: string) => Promise<void>;

const followUps = new Map<string, FollowUp[]>();

/**
 * Runs `fn` after any step that enters one of `states`, including one a
 * link or a timer ran. It must be safe to run twice: a stay-put step
 * "enters" its state again, and the library's `sent` list doesn't say where
 * a linked step came from.
 */
export function onEnter(machine: string, states: readonly string[], fn: FollowUp) {
  for (const state of states) {
    const key = `${machine}:${state}`;
    followUps.set(key, [...(followUps.get(key) ?? []), fn]);
  }
}

const MAX_DEPTH = 8;
let depth = 0;

/** The follow-ups of a step and of every step its links ran, in order. */
export async function runFollowUps(
  ctx: FollowUpCtx,
  machine: string,
  id: string,
  result: SendResult | TimerResult,
) {
  if (result.status !== "transitioned") return;
  depth++;
  try {
    if (depth > MAX_DEPTH)
      throw new Error(`Follow-ups went ${MAX_DEPTH} deep from ${machine} ${id}: is one undoing another?`);
    for (const step of [{ machine, id, to: result.to }, ...result.sent])
      for (const fn of followUps.get(`${step.machine}:${step.to}`) ?? []) await fn(ctx, step.id);
  } finally {
    depth--;
  }
}

type Sendable = { id: string; send: (...args: any[]) => Promise<SendResult<any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** `machine.send`, then the follow-ups. Endpoints use this instead of `send`. */
export async function sendThen<M extends Sendable>(
  machine: M,
  ...args: Parameters<M["send"]>
): Promise<Awaited<ReturnType<M["send"]>>> {
  const result = (await machine.send(...args)) as Awaited<ReturnType<M["send"]>>;
  await runFollowUps(args[0] as FollowUpCtx, machine.id, args[1] as string, result);
  return result;
}
