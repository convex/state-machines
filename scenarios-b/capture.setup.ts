import { vi } from "vitest";
import type { defineMachine } from "../convex/lib/machine";
import type { booking } from "./convex/booking/booking";
import type { delivery } from "./convex/dispatch/delivery";
import type { kyc } from "./convex/kyc/kyc";
import type { match } from "./convex/lobby/match";
import type { player } from "./convex/lobby/player";
import type { post } from "./convex/publishing/post";
import type { revision } from "./convex/publishing/revision";
import type schema from "./convex/schema";

// Capture callbacks for fault injection only in Vitest. Deployed machines
// expose no implementation, and use the unchanged library without this seam.
const captured = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../convex/lib/machine", async (original) => {
  const library = await original<typeof import("../convex/lib/machine")>();
  return {
    ...library,
    defineMachine: (...args: Parameters<typeof library.defineMachine>) => {
      captured.set(args[1].name, args[2]);
      return library.defineMachine(...args);
    },
  };
});
type Scenario = typeof delivery | typeof booking | typeof kyc | typeof match | typeof player | typeof post | typeof revision;
export type Code<M extends Scenario> = Parameters<typeof defineMachine<typeof schema, M["~types"]["rules"]>>[2];
export function callbacks<M extends Scenario>(machine: M): Code<M> {
  return captured.get(machine.name) as Code<M>;
}
