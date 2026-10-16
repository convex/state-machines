// Test-only callback capture. v6 intentionally exposes no implementation.
// The real defineMachine receives the same code; tests can replace a callback
// to reproduce malformed deployed JavaScript without changing production code.
import { vi } from "vitest";
import type { defineMachine } from "../../convex/lib/machine";
import type schema from "./schema";
import type { payment } from "./order/payment";
import type { fulfillment } from "./order/fulfillment";
import type { subscription } from "./subscription/subscription";
import type { approval } from "./approval/approval";
import type { lifecycle, firstResponse, resolution } from "./ticket/ticket";
import type { review } from "./approval/review";

const captured = vi.hoisted(() => new WeakMap<object, unknown>());
vi.mock("../../convex/lib/machine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../convex/lib/machine")>();
  return {
    ...actual,
    defineMachine: (...args: Parameters<typeof actual.defineMachine>) => {
      const machine = actual.defineMachine(...args);
      captured.set(machine, args[2]);
      return machine;
    },
  };
});

type Scenario =
  | typeof payment
  | typeof fulfillment
  | typeof subscription
  | typeof approval
  | typeof review
  | typeof lifecycle
  | typeof firstResponse
  | typeof resolution;
export type Code<M extends Scenario> = Parameters<typeof defineMachine<typeof schema, M["~types"]["rules"]>>[2];
export function codeOf<M extends Scenario>(machine: M): Code<M> {
  const code = captured.get(machine);
  if (!code) throw new Error("Import test.code before loading the scenario catalog.");
  return code as Code<M>;
}
