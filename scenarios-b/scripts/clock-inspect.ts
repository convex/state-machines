// A real subscription, because convex-test does not model query caching.
// Passing time alone must not be mistaken for a reactive database change.
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { readFileSync } from "node:fs";
import { api } from "../convex/_generated/api";

const config = JSON.parse(readFileSync(new URL("../.convex/local/default/config.json", import.meta.url), "utf8"));
const url = new URL(process.env.CONVEX_URL ?? "http://127.0.0.1:3260");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== String(config.ports.cloud))
  throw new Error("This check only targets the configured local backend.");
type Identity = { subject: string; issuer: string; role?: string };
type Admin = {
  setAdminAuth(token: string, identity?: Identity): void;
  function(name: string, componentPath: undefined, args: Record<string, unknown>): Promise<unknown>;
};
const customer = new ConvexHttpClient(url.origin) as ConvexHttpClient & Admin;
customer.setAdminAuth(config.adminKey, { subject: "clock_customer", issuer: "https://scenarios-b.test" });
const provider = new ConvexHttpClient(url.origin) as ConvexHttpClient & Admin;
provider.setAdminAuth(config.adminKey);
const desk = new ConvexClient(url.origin) as ConvexClient & Admin;
desk.setAdminAuth(config.adminKey, { subject: "clock_desk", issuer: "https://scenarios-b.test", role: "desk" });
let unsubscribe: (() => void) | undefined;
try {
  const startsAt = Date.now() + 4_000;
  const slotId = await customer.mutation(api.booking.functions.createSlot, { label: "Clock inspect", startsAt, capacity: 1, price: 10 });
  const created = await customer.mutation(api.booking.functions.request, { slotId, customer: "clock_customer" });
  if (created.status !== "done") throw new Error("Booking refused.");
  await provider.function("booking/functions:paid", undefined, { bookingId: created.id, paymentId: "clock_test" });
  const updates: boolean[] = [];
  let first: (() => void) | undefined;
  const observed = new Promise<void>((resolve) => { first = resolve; });
  unsubscribe = desk.onUpdate(api.booking.functions.nextSteps, { bookingId: created.id }, (value) => {
    updates.push(value!.events.find((step) => step.event === "NO_SHOW")!.allowed === true);
    first?.();
  });
  await Promise.race([observed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("No subscription update.")), 5_000))]);
  if (Date.now() >= startsAt || updates[0] !== false) throw new Error("The initial query missed the pre-start state.");
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, startsAt + 750 - Date.now())));
  if (updates.length !== 1 || updates[0] !== false) throw new Error(`Unexpected clock-only updates: ${updates}`);
  console.log("After the slot starts: one subscription update, NO_SHOW still cached as false.");
  const result = await provider.mutation(api.booking.functions.desk, { bookingId: created.id, event: { type: "NO_SHOW" } });
  // Internal code never bypasses roles. This unimpersonated call is refused.
  if (result.status !== "rejected" || result.code !== "NOT_ALLOWED") throw new Error("The role check was bypassed.");
  provider.setAdminAuth(config.adminKey, { subject: "clock_desk", issuer: "https://scenarios-b.test", role: "desk" });
  const marked = await provider.mutation(api.booking.functions.desk, { bookingId: created.id, event: { type: "NO_SHOW" } });
  if (marked.status !== "done") throw new Error("Mutation did not check the current clock.");
  console.log("The desk's mutation checks the current clock and marks the no-show successfully.");
} finally {
  unsubscribe?.();
  await desk.close();
}
