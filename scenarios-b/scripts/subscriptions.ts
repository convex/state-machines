// Scenario 10's pings, on a real backend: how often a dispatcher's board
// (a query over the deliveries on the road) runs again while one driver
// pings 10 times, with the position on the delivery row and on its own row.
// The board returns the time it ran, so every run reaches the client.
//
//   CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3260 --local-site-port 3261
//   npx tsx scripts/subscriptions.ts
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

const url = process.env.CONVEX_URL ?? "http://127.0.0.1:3260";
const http = new ConvexHttpClient(url);
const driverId = await http.mutation(api.dispatch.functions.addDriver, { name: `Driver ${Date.now()}` });
const deliveryId = await http.mutation(api.dispatch.functions.createDelivery, { order: "Pizza" });
const as = (event: { type: "ACCEPT" } | { type: "PICK_UP"; lat: number; lng: number }) =>
  http.mutation(api.dispatch.functions.driverSends, { deliveryId, driverId, event });
await as({ type: "ACCEPT" });
await as({ type: "PICK_UP", lat: -31.95, lng: 115.86 });

const live = new ConvexClient(url);
let updates = 0;
const settled = () => new Promise((resolve) => setTimeout(resolve, 300));
const stop = live.onUpdate(api.dispatch.functions.onTheRoad, {}, () => updates++);
await settled();
const count = async (label: string, ping: (step: number) => Promise<unknown>) => {
  const before = updates;
  for (let step = 1; step <= 10; step++) {
    await ping(step);
    await settled();
  }
  console.log(`${label}: the board ran again ${updates - before} times for 10 pings.`);
};
await count("On the delivery row", (step) =>
  http.mutation(api.dispatch.functions.pingOnRow, { deliveryId, lat: -31.95 + step / 1000, lng: 115.86 }),
);
await count("On a row of its own", (step) =>
  http.mutation(api.dispatch.functions.ping, { deliveryId, lat: -31.95 + step / 1000, lng: 115.86 }),
);
stop();
await live.close();
