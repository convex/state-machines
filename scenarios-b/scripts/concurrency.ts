// Scenario 6's "no overbooking under concurrency", on a real backend rather
// than convex-test (which runs mutations one at a time). Fires N bookings at
// one slot at once, each from its own client, and counts what they got. Then
// every held booking cancels at once: each cancel finds the first in line
// and sends it OFFER, so two cancels that found the same booking conflict,
// and one runs again and finds the next.
//
//   npm run dev          # a local backend on 3260 (CONVEX_AGENT_MODE=anonymous)
//   npx tsx scripts/concurrency.ts [requests] [capacity]
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

const url = process.env.CONVEX_URL ?? "http://127.0.0.1:3260";
const requests = Number(process.argv[2] ?? 40);
const capacity = Number(process.argv[3] ?? 3);

const admin = new ConvexHttpClient(url);
const slotId = await admin.mutation(api.booking.functions.createSlot, {
  label: `Concurrency check ${new Date().toISOString()}`,
  startsAt: Date.now() + 60 * 60_000,
  capacity,
  price: 10,
});
const client = () => new ConvexHttpClient(url);

const started = Date.now();
const results = await Promise.all(
  Array.from({ length: requests }, (_, index) =>
    client().mutation(api.booking.functions.request, { slotId, customer: `Customer ${index}` }, { skipQueue: true }),
  ),
);
const count = (kind: string) => results.filter((result) => result.kind === kind).length;
console.log(
  `${requests} requests at once for ${capacity} places, in ${Date.now() - started} ms: ` +
    `${count("held")} held, ${count("waitlisted")} waitlisted, ${requests - count("held") - count("waitlisted")} other.`,
);

const held = results.filter((result) => result.kind === "held").map((result) => result.id);
await Promise.all(
  held.map((bookingId) =>
    client().mutation(api.booking.functions.send, { bookingId, event: { type: "CANCEL" } }, { skipQueue: true }),
  ),
);
const kinds = await Promise.all(
  results.map(async ({ id }) => (await admin.query(api.booking.functions.nextSteps, { bookingId: id }))!.kind),
);
const offered = kinds.filter((kind) => kind === "offered").length;
const waiting = kinds.filter((kind) => kind === "waitlisted").length;
console.log(`${held.length} cancels at once: ${offered} offered, ${waiting} still waiting.`);
if (count("held") !== capacity || offered !== held.length) process.exit(1);
