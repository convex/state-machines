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

// Local anonymous deployments accept test identities signed by their admin
// key. Read it from the local config without printing it or putting it in argv.
const { readFileSync } = await import("node:fs");
const config = JSON.parse(readFileSync(new URL("../.convex/local/default/config.json", import.meta.url), "utf8"));
const endpoint = new URL(url);
if (!["localhost", "127.0.0.1"].includes(endpoint.hostname) || endpoint.port !== String(config.ports.cloud))
  throw new Error("This check only targets the configured local backend.");
// setAdminAuth is the Convex client's local test identity API.
type AdminClient = ConvexHttpClient & { setAdminAuth(token: string, identity: { subject: string; issuer: string }): void };
const client = (subject: string) => {
  const client = new ConvexHttpClient(url) as AdminClient;
  client.setAdminAuth(config.adminKey, { subject, issuer: "https://scenarios-b.test" });
  return client;
};

const admin = new ConvexHttpClient(url);
const slotId = await admin.mutation(api.booking.functions.createSlot, {
  label: `Concurrency check ${new Date().toISOString()}`,
  startsAt: Date.now() + 60 * 60_000,
  capacity,
  price: 10,
});

const started = Date.now();
const attempts = await Promise.all(
  Array.from({ length: requests }, (_, index) =>
    client(`Customer ${index}`).mutation(api.booking.functions.request, { slotId, customer: `Customer ${index}` }, { skipQueue: true }),
  ),
);
const results = attempts.map((result, index) => {
  if (result.status !== "done") throw new Error(`Booking ${index} refused: ${JSON.stringify(result)}`);
  return { ...result, customer: `Customer ${index}` };
});
const count = (kind: string) => results.filter((result) => result.to === kind).length;
console.log(
  `${requests} requests at once for ${capacity} places, in ${Date.now() - started} ms: ` +
    `${count("held")} held, ${count("waitlisted")} waitlisted, ${requests - count("held") - count("waitlisted")} other.`,
);

const held = results.filter((result) => result.to === "held");
await Promise.all(
  held.map(({ id: bookingId, customer }) =>
    client(customer).mutation(api.booking.functions.send, { bookingId, event: { type: "CANCEL" } }, { skipQueue: true }),
  ),
);
const kinds = await Promise.all(
  results.map(async ({ id, customer }) => (await client(customer).query(api.booking.functions.nextSteps, { bookingId: id }))!.kind),
);
const offered = kinds.filter((kind) => kind === "offered").length;
const waiting = kinds.filter((kind) => kind === "waitlisted").length;
console.log(`${held.length} cancels at once: ${offered} offered, ${waiting} still waiting.`);
if (count("held") !== capacity || offered !== held.length) process.exit(1);
