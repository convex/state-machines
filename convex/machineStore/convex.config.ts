import { defineComponent } from "convex/server";

// What the machine library (convex/lib/machine.ts) keeps outside the app's
// rows: each machine's history, the receipts for request IDs, and the
// bookkeeping of pending timers. The machines' state stays in the app's rows,
// and nothing here reads it.
export default defineComponent("machineStore");
