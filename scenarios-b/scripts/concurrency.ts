// Scenario 6's "no overbooking under concurrency", on a real backend rather
// than convex-test (which runs mutations one at a time). Fires N bookings at
// one slot at once, each from its own client, and counts what they got.
//
//   CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3260 --local-site-port 3261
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

const started = Date.now();
const results = await Promise.all(
  Array.from({ length: requests }, (_, index) =>
    new ConvexHttpClient(url).mutation(
      api.booking.functions.request,
      { slotId, customer: `Customer ${index}` },
      { skipQueue: true },
    ),
  ),
);
const count = (status: string) => results.filter((result) => result.status === status).length;
console.log(
  `${requests} requests at once for ${capacity} places, in ${Date.now() - started} ms: ` +
    `${count("held")} held, ${count("waitlisted")} waitlisted, ${requests - count("held") - count("waitlisted")} other.`,
);
if (count("held") !== capacity) process.exit(1);
