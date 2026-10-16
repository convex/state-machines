// Compile probes for the v7 boundaries. Nothing runs this file.
import { defineMachine, defineMachines } from "../../convex/lib/machine";
import type { MutationCtx } from "./functions";
import { machines } from "./machines";
import { probeSchema, counter } from "./timerProbe.fixture";
import { internal } from "./_generated/api";

declare const ctx: MutationCtx;
export async function publicOperators() {
  // @ts-expect-error overdueTimers requires the internal brand
  await machines.overdueTimers(ctx, {});
  // @ts-expect-error rearmTimer requires the internal brand
  await machines.rearmTimer(ctx, { machine: "payment", id: "id", event: "NEVER_PAID" });
  // @ts-expect-error pruneHistory requires the internal brand
  await machines.pruneHistory(ctx, { before: 0 });
  // @ts-expect-error delivery requires the internal brand
  await machines.deliver(ctx, { machine: "payment", id: "id", event: "NEVER_PAID", dueAt: 0 });
}

// @ts-expect-error the old brand-adding helper is gone
machines.internal;
// @ts-expect-error the old public guard helper is gone
machines.guard;
// @ts-expect-error a public mutation cannot be the delivery reference
const publicDelivery: typeof internal.machines.deliver = {} as import("convex/server").FunctionReference<"mutation", "public">;
void publicDelivery;

// The same definition compiles once its missing refusal policy is supplied.
const missingPolicy = {
  name: "missingPolicy",
  table: "counters",
  events: { server: { CREATE: {}, GO: {} } },
  states: {
    start: { on: { CREATE: { to: "done" } } },
    running: { on: { GO: { sends: [{ machine: "other", event: "HOP" }] } } },
    done: {},
  },
} as const;
// @ts-expect-error every link must name its refusal policy
defineMachine(probeSchema, missingPolicy, { links: { "other.HOP": () => [] } });
defineMachine(
  probeSchema,
  {
    ...missingPolicy,
    states: { ...missingPolicy.states, running: { on: { GO: { sends: [{ machine: "other", event: "HOP", onRefused: "ignore" }] } } } },
  },
  { links: { "other.HOP": () => [] } },
);

// @ts-expect-error catalogs require Convex's raw builders
defineMachines(probeSchema, [counter], {});
