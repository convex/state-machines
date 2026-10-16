import { compareValues, ConvexError, type Value } from "convex/values";
import type { MutationCtx } from "../functions";

// A provider retries a webhook it isn't sure arrived, under the same event
// ID. v4 keeps no request receipts, so the endpoint keeps the IDs it has
// seen, in an app table, and a redelivery stops here before any machine sees
// it. The ID is kept whatever the machine did with the event: a refused
// event's redelivery is dropped too.

/** True the first time an event ID arrives, false for a redelivery. The same scoped ID on another target or event is an error. */
export async function firstDelivery(ctx: MutationCtx, eventId: string, event: Value) {
  const seen = await ctx.db
    .query("providerEvents")
    .withIndex("by_eventId", (q) => q.eq("eventId", eventId))
    .unique();
  if (!seen) {
    await ctx.db.insert("providerEvents", { eventId, event });
    return true;
  }
  if (compareValues(seen.event, event) !== 0)
    throw new ConvexError({ code: "EVENT_ID_REUSED", message: `The provider's event ${eventId} came with another event.` });
  return false;
}
