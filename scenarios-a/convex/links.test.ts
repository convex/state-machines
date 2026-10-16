import { expect, test } from "vitest";
import { machines } from "./machines";
import { approval } from "./approval/approval";
import { review } from "./approval/review";
import { job } from "./job/job";
import { fulfillment } from "./order/fulfillment";
import { payment } from "./order/payment";
import { subscription } from "./subscription/subscription";
import { firstResponse, lifecycle, resolution } from "./ticket/ticket";

// The catalog checks link names and sender roles together. Payload shapes
// and target tables still need runtime validation (approval.test.ts).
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
  expect(machines.manifests).toHaveLength(9);
  expect(machines.manifests.map((item) => item.name)).toEqual(all.map((item) => item.name));
});

test("constant fragments expand into every intended state in all five scenarios", () => {
  const sources = (machine: (typeof machines.manifests)[number], event: string) =>
    machine.transitions
      .filter((step) => step.event === event)
      .map((step) => step.from)
      .sort();
  for (const [name, event, states] of [
    ["payment", "CANCEL", ["awaiting", "authorised"]],
    ["subscription", "CANCEL", ["trialing", "active", "past_due", "charging", "grace", "paused"]],
    ["approval", "APPROVE", ["pending", "escalated"]],
    ["lifecycle", "SOLVE", ["open", "pending_customer", "on_hold"]],
    ["job", "CANCEL", ["queued", "running", "retrying"]],
  ] as const)
    expect(
      sources(
        machines.manifests.find((machine) => machine.name === name)!,
        event,
      ),
      name,
    ).toEqual([...states].sort());
});
