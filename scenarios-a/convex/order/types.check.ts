import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { defineMachine, type MutationCtx } from "../machines";
import { fulfillment } from "./fulfillment";
import { payment } from "./payment";

// Compile-time checks for scenario 1. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;

declare const ctx: MutationCtx; // the app's guarded mutation ctx, and an effect's
declare const orderId: Id<"orders">;
declare const documentId: Id<"documents">;
declare const lines: { productId: Id<"products">; quantity: number; price: number }[];

// The two machines' states come from the two fields.
assert<
  Equal<
    (typeof payment)["~types"]["kind"],
    "awaiting" | "authorised" | "capturing" | "captured" | "refunding" | "refunded" | "voided"
  >
>();
assert<Equal<(typeof fulfillment)["~types"]["kind"], "unfulfilled" | "packed" | "shipped" | "delivered" | "returned" | "cancelled">>();

export async function creating() {
  // Both machines' states, and no rev: v2's `fulfilmentRev: 0` is gone.
  await payment.create(ctx, {
    customerId: "ana",
    lines,
    total: 12,
    paymentState: { kind: "awaiting" },
    fulfillmentState: { kind: "unfulfilled" },
  });
  // @ts-expect-error the fulfillment's state is required too
  await payment.create(ctx, { customerId: "ana", lines, total: 12, paymentState: { kind: "awaiting" } });
  await payment.create(ctx, {
    customerId: "ana",
    lines,
    total: 12,
    // @ts-expect-error the calling machine's start state is checked
    paymentState: { kind: "captured", chargeId: "ch_1", capturedAt: 1 },
    fulfillmentState: { kind: "unfulfilled" },
  });
  // Not caught: a sibling's start state is only checked at runtime (NOT_A_START).
  await payment.create(ctx, {
    customerId: "ana",
    lines,
    total: 12,
    paymentState: { kind: "awaiting" },
    fulfillmentState: { kind: "shipped", carrier: "DPD", trackingNumber: "1", shippedAt: 1 },
  });
}

export async function writes() {
  await ctx.db.patch("orders", orderId, { total: 10 });
  // @ts-expect-error the fulfillment belongs to its machine
  await ctx.db.patch("orders", orderId, { fulfillmentState: { kind: "shipped", carrier: "DPD", trackingNumber: "1", shippedAt: 1 } });
  // @ts-expect-error so does the payment
  await ctx.db.patch("orders", orderId, { paymentState: { kind: "awaiting" } });
  // @ts-expect-error orders are created by a machine's create()
  await ctx.db.insert("orders", {} as never);
}

// A link is typed by what the target receives from the sender.
type DeclineArgs = Parameters<typeof payment.implementation.effects.decline>[1];
declare const send: DeclineArgs["send"];
send(fulfillment, orderId, { type: "ORDER_CANCELLED" });
// @ts-expect-error the fulfillment receives no SHIPPED from the payment
send(fulfillment, orderId, { type: "SHIPPED" });
// @ts-expect-error PACK is the warehouse's, not the payment's to send
send(fulfillment, orderId, { type: "PACK" });
// @ts-expect-error a document's ID isn't an order's
send(fulfillment, documentId, { type: "ORDER_CANCELLED" });

// The rules, probed on a copy of the fulfillment machine.
const rules = {
  name: "fulfillmentProbe",
  table: "orders",
  field: "fulfillmentState",
  initial: "unfulfilled",
  events: { public: { SHIP: { carrier: v.string(), trackingNumber: v.string() } } },
} as const;
const ends = { delivered: {}, returned: {}, cancelled: {} } as const;
const ship = { effects: { ship: async () => ({ carrier: "DPD", trackingNumber: "1", shippedAt: 1 }) } };

defineMachine(
  {
    ...rules,
    states: {
      unfulfilled: {},
      // @ts-expect-error shipped has data (carrier, trackingNumber, shippedAt), so entering it needs an effect
      packed: { on: { SHIP: { to: "shipped" } } },
      shipped: {},
      ...ends,
    },
  },
  {},
);

defineMachine(
  {
    ...rules,
    states: {
      unfulfilled: {},
      // @ts-expect-error a `sends` must be "machine.EVENT"
      packed: { on: { SHIP: { to: "shipped", effect: "ship", sends: "SHIPPED" } } },
      shipped: {},
      ...ends,
    },
  },
  ship,
);

// Not caught: the declaration is a string, checked for its shape only.
// "payment.SHIPPED" isn't an event the payment receives, and this compiles.
// checkLinks (links.test.ts) finds it; the effect's typed `send` couldn't send it.
defineMachine(
  {
    ...rules,
    states: {
      unfulfilled: {},
      packed: { on: { SHIP: { to: "shipped", effect: "ship", sends: "payment.SHIPPED" } } },
      shipped: {},
      ...ends,
    },
  },
  ship,
);

// Effects get the state narrowed to where they run from: cancelFree runs
// from the `cancellable` group, so it sees awaiting or authorised.
type CancelArgs = Parameters<typeof payment.implementation.effects.cancelFree>[1];
assert<Equal<CancelArgs["state"]["kind"], "awaiting" | "authorised">>();
assert<Equal<CancelArgs["event"], { type: "CANCEL" }>>();
// A timer's event is just its name.
type ExpireArgs = Parameters<typeof payment.implementation.effects.expireUnpaid>[1];
assert<Equal<ExpireArgs["event"], { type: "NEVER_PAID" }>>();
