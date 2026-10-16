import type { Code } from "../test.code";
import { v } from "convex/values";
import { defineMachine } from "../../../convex/lib/machine";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import schema from "../schema";
import { fulfillment } from "./fulfillment";
import { payment } from "./payment";

// Compile-time checks for scenario 1. Nothing runs this file. Each
// expected error must really be an error when this app typechecks.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => undefined as unknown as T;
declare const ctx: MutationCtx;
declare const orderId: Id<"orders">;
declare const documentId: Id<"documents">;
declare const lines: { productId: Id<"products">; quantity: number; price: number }[];
assert<Equal<(typeof payment)["~types"]["kind"], "awaiting" | "authorised" | "capturing" | "captured" | "refunding" | "refunded" | "voided">>();
assert<Equal<(typeof fulfillment)["~types"]["kind"], "unfulfilled" | "packed" | "shipped" | "delivered" | "returned" | "cancelled">>();

export async function creating() {
  // No state fields to supply, for either machine. Their starts choose both.
  await payment.create(ctx, { customerId: "ana", lines, total: 12 }, { type: "PLACE" });
  await payment.create(
    ctx,
    {
      customerId: "ana",
      lines,
      total: 12,
      // @ts-expect-error no caller-supplied sibling state, so v3's non-start hole is gone
      fulfillmentState: { kind: "shipped", carrier: "DPD", trackingNumber: "1", shippedAt: 1 },
    },
    { type: "PLACE" },
  );
  // @ts-expect-error only a start event creates a row
  await payment.create(ctx, { customerId: "ana", lines, total: 12 }, { type: "CANCEL" });
}

export async function writes() {
  await ctx.db.patch("orders", orderId, { total: 10 });
  // @ts-expect-error the fulfillment belongs to its machine
  await ctx.db.patch("orders", orderId, { fulfillmentState: { kind: "shipped", carrier: "DPD", trackingNumber: "1", shippedAt: 1 } });
  // @ts-expect-error so does the payment
  await ctx.db.patch("orders", orderId, { paymentState: { kind: "awaiting" } });
  // @ts-expect-error orders are created by a machine's create()
  await ctx.db.insert("orders", {} as never);
  // @ts-expect-error delete must go through internal purge()
  await ctx.db.delete("orders", orderId);
  // @ts-expect-error the library's own tables are protected too
  await ctx.db.insert("machineHistory", {} as never);
  // @ts-expect-error a document's ID isn't an order's
  await payment.send(ctx, documentId, { type: "CANCEL" });
}

const rules = {
  name: "fulfillmentProbe",
  table: "orders",
  field: "fulfillmentState",
  events: { server: { PLACE: {}, SHIP: { carrier: v.string(), trackingNumber: v.string() } } },
} as const;
const ends = { shipped: {}, delivered: {}, returned: {}, cancelled: {} } as const;
defineMachine(
  schema,
  {
    ...rules,
    states: {
      start: { on: { PLACE: { to: "unfulfilled" } } },
      unfulfilled: {},
      // @ts-expect-error shipped has data, so entering it needs an effect
      packed: { on: { SHIP: { to: "shipped" } } },
      ...ends,
    },
  },
  {},
);

// Link names are still checked by the catalog rather than against target types.
// This compiles. defineMachines rejects it when assembled with the payment machine.
defineMachine(
  schema,
  {
    ...rules,
    states: {
      start: { on: { PLACE: { to: "unfulfilled" } } },
      unfulfilled: {},
      packed: { on: { SHIP: { sends: [{ machine: "payment", event: "SHIPPED", onRefused: "rollback" }] } } },
      ...ends,
    },
  },
  { links: { "payment.SHIPPED": () => orderId } },
);

type CancelArgs = Parameters<Code<typeof payment>["effects"]["cancelFree"]>[1];
assert<Equal<CancelArgs["state"]["kind"], "awaiting" | "authorised">>();
assert<Equal<CancelArgs["event"], Readonly<{ type: "CANCEL" }>>>();
type ExpireArgs = Parameters<Code<typeof payment>["effects"]["expireUnpaid"]>[1];
assert<Equal<ExpireArgs["event"], Readonly<{ type: "NEVER_PAID" }>>>();

export async function callbackInputs(ctx: Parameters<Code<typeof payment>["effects"]["cancelFree"]>[0], args: CancelArgs) {
  // @ts-expect-error callback state is readonly
  args.state.kind = "awaiting";
  // @ts-expect-error callback event is readonly
  args.event.type = "CANCEL";
  // @ts-expect-error callback row is readonly
  args.row.total = 0;
  // @ts-expect-error effects cannot run another mutation outside their step
  await ctx.runMutation({});
  // @ts-expect-error effects cannot run another query
  await ctx.runQuery({});
  // Readonly is shallow in the types; the runtime deep-freezes this too.
  args.row.lines[0].quantity++;
}

export async function oldSnapshot() {
  // @ts-expect-error v6 send has no expectedState option
  await payment.send(ctx, orderId, { type: "CANCEL" }, { expectedState: { kind: "awaiting" } });
}
