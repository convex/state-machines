import { expect, test } from "vitest";
import { checkLinks } from "../../convex/lib/machine";
import { approval } from "./approval/approval";
import { review } from "./approval/review";
import { job } from "./job/job";
import { fulfillment } from "./order/fulfillment";
import { payment } from "./order/payment";
import { subscription } from "./subscription/subscription";
import { firstResponse, lifecycle, resolution } from "./ticket/ticket";

// An effect's `send` is typed against its target, but the transition's
// `sends` is a "machine.EVENT" string the types only check the shape of, so
// this checks the declarations line up across machines.
const all = [payment, fulfillment, subscription, review, approval, lifecycle, firstResponse, resolution, job];

test("every declared link names an event its target receives from the sender, and every received event is sent", () => {
  expect(all.map((machine) => `${machine.table}.${machine.field}`)).toEqual([
    "orders.paymentState",
    "orders.fulfillmentState",
    "subscriptions.state",
    "documents.state",
    "approvals.state",
    "tickets.lifecycleState",
    "tickets.firstResponseState",
    "tickets.resolutionState",
    "jobs.state",
  ]);
  expect(checkLinks(all.map((machine) => machine.manifest))).toEqual([]);
});
