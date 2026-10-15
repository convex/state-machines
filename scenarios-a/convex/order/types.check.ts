import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { defineMachine } from "../machines";
import { fulfilment } from "./fulfilment";
import { payment } from "./payment";

// Compile-time checks for scenario 1. `tsc --noEmit -p convex` checks this
// file and nothing runs it. Each @ts-expect-error must really be an error.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;

declare const ctx: MutationCtx; // the app's guarded mutation ctx
declare const orderId: Id<"orders">;
declare const lines: { productId: Id<"products">; quantity: number; price: number }[];

// The two machines' states come from the two fields.
assert<
  Equal<
    (typeof payment)["~types"]["status"],
    "awaiting" | "authorised" | "capturing" | "captured" | "refunding" | "refunded" | "voided"
  >
>();
assert<Equal<(typeof fulfilment)["~types"]["status"], "unfulfilled" | "packed" | "shipped" | "delivered" | "returned" | "cancelled">>();

export async function creating() {
  await payment.create(ctx, { customerId: "ana", lines, total: 12, fulfilmentRev: 0 });
  // A library bug: create leaves out its own rev and every machine field on
  // the row, but not the other machine's rev, which it then overwrites with 0.
  // @ts-expect-error fulfilmentRev is required here, though create sets it
  await payment.create(ctx, { customerId: "ana", lines, total: 12 });
  // @ts-expect-error and passing the sibling's state is refused, as it should be
  await payment.create(ctx, { customerId: "ana", lines, total: 12, fulfilmentRev: 0, fulfilment: { status: "packed", packedAt: 1 } });
}

export async function writes() {
  await ctx.db.patch("orders", orderId, { total: 10 });
  // @ts-expect-error the fulfilment belongs to its machine
  await ctx.db.patch("orders", orderId, { fulfilment: { status: "shipped", carrier: "DPD", trackingNumber: "1", shippedAt: 1 } });
  // @ts-expect-error so does the payment's rev
  await ctx.db.patch("orders", orderId, { paymentRev: 3 });
  // @ts-expect-error orders are created by payment.create()
  await ctx.db.insert("orders", {} as never);
}

// The rules, probed on a copy of the fulfilment machine.
const rules = {
  id: "fulfilmentProbe",
  table: "orders",
  field: "fulfilment",
  initial: "unfulfilled",
  events: { SHIP: { carrier: v.string(), trackingNumber: v.string() } },
  effects: { ship: { returns: "shipped", description: "Ships it." } },
} as const;
const ends = {
  delivered: {},
  returned: {},
  cancelled: {},
} as const;

defineMachine({
  ...rules,
  states: {
    unfulfilled: {},
    // @ts-expect-error shipped has data (carrier, trackingNumber, shippedAt), so entering it needs an effect
    packed: { on: { SHIP: { to: "shipped" } } },
    shipped: {},
    ...ends,
  },
});

defineMachine({
  ...rules,
  states: {
    unfulfilled: {},
    packed: {
      on: {
        // @ts-expect-error a link through a path that isn't on the row
        SHIP: { to: "shipped", effect: "ship", sends: { machine: "payment", event: "SHIPPED", to: "paymentId" } },
      },
    },
    shipped: {},
    ...ends,
  },
});

// Not caught: the other machine's event name is a plain string. "SHIPPED"
// isn't an event the payment receives, and this compiles. Only checkLinks
// (order.test.ts) and the link's runtime check find it.
defineMachine({
  ...rules,
  states: {
    unfulfilled: {},
    packed: {
      on: { SHIP: { to: "shipped", effect: "ship", sends: { machine: "payment", event: "SHIPPED", to: "_id" } } },
    },
    shipped: {},
    ...ends,
  },
});

// Effects get the state narrowed to where they run from: cancelFree runs
// from the `cancellable` group, so it sees awaiting or authorised.
type CancelArgs = Parameters<typeof payment.implementation.effects.cancelFree>[1];
assert<Equal<CancelArgs["state"]["status"], "awaiting" | "authorised">>();
assert<Equal<CancelArgs["event"], { type: "CANCEL" }>>();
