import { customCtx, customMutation } from "convex-helpers/server/customFunctions";
import {
  internalMutation as rawInternalMutation,
  mutation as rawMutation,
  type MutationCtx as RawMutationCtx,
} from "./_generated/server";
import { booking } from "./booking/booking";
import { delivery } from "./dispatch/delivery";
import { kyc } from "./kyc/kyc";
import { access, onboarding } from "./kyc/parallel";
import { match } from "./lobby/match";
import { player } from "./lobby/player";
import { guardWrites } from "./machines";
import { post } from "./publishing/post";
import { revision } from "./publishing/revision";

// The app's mutation builders, as in the root's convex/functions.ts: writing
// any machine's state field (or its rev) is a compile error, and a runtime
// STATE_WRITE_OUTSIDE_MACHINE if something gets past the types.
const guard = guardWrites([booking, match, player, post, revision, kyc, onboarding, access, delivery]);

/** The ctx these mutations' handlers get. */
export type MutationCtx = Omit<RawMutationCtx, "db"> & { db: ReturnType<typeof guard> };

export const mutation = customMutation(
  rawMutation,
  customCtx((ctx) => ({ db: guard(ctx.db) })),
);
export const internalMutation = customMutation(
  rawInternalMutation,
  customCtx((ctx) => ({ db: guard(ctx.db) })),
);
