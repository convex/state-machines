import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
  type MutationCtx as RawMutationCtx,
} from "./_generated/server";
import { guardWrites } from "./machines";
import { project } from "./project";
import { version } from "./version";

// The app's mutation builders. Their `ctx.db` belongs to no machine: writing
// a machine's state (projects.stage, projects.stageRev, versions.build) is a
// compile error, and if something gets past the types, it throws
// STATE_WRITE_OUTSIDE_MACHINE. The machines write through the db underneath.
// App code imports `mutation` from here, not from ./_generated/server.
const guard = guardWrites([project, version]);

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
