import { expect, test } from "vitest";
import { checkLinks } from "../../convex/lib/machine";
// Loads every machine, which registers it.
import "./functions";
import { manifests } from "./machines";

// The types can't check one machine's `sends` against another's `receives`
// (a typo'd event name compiles: order/types.check.ts), so this does.
test("every declared link names an event its target receives from the sender", () => {
  const all = manifests();
  expect(all.map((machine) => machine.id).sort()).toEqual([
    "approval",
    "firstResponse",
    "fulfilment",
    "job",
    "payment",
    "resolution",
    "review",
    "subscription",
    "ticket",
  ]);
  expect(checkLinks(all)).toEqual([]);
});
