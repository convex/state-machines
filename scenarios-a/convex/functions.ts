import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
  type MutationCtx as RawMutationCtx,
} from "./_generated/server";
import { approval } from "./approval/approval";
import { review } from "./approval/review";
import { job } from "./job/job";
import { guardWrites } from "./machines";
import { fulfilment } from "./order/fulfilment";
import { payment } from "./order/payment";
import { subscription } from "./subscription/subscription";
import { firstResponse, resolution, ticket } from "./ticket/ticket";

// The app's mutation builders. Their `ctx.db` can't write any machine's
// fields (a compile error, and STATE_WRITE_OUTSIDE_MACHINE at runtime); the
// machines write through the db underneath. App code imports `mutation` from
// here, not from ./_generated/server. Importing this file also loads every
// machine, which is what registers them for links, timers and the guard.
const guard = guardWrites([
  payment,
  fulfilment,
  subscription,
  review,
  approval,
  ticket,
  firstResponse,
  resolution,
  job,
]);

/** The ctx these mutations' handlers get, for helpers they call. */
export type MutationCtx = Omit<RawMutationCtx, "db"> & { db: ReturnType<typeof guard> };

export const mutation = customMutation(
  rawMutation,
  customCtx((ctx) => ({ db: guard(ctx.db) })),
);
export const internalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => ({ db: guard(ctx.db) })),
);
