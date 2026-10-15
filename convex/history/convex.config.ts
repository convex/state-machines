import { defineComponent } from "convex/server";

// History, request receipts and stored manifests for the machine library
// (convex/lib/machine.ts). Copied from the v1 lab's nativeCharts component,
// unchanged apart from its name. It never sees the app's tables or code: each
// machine's state stays in the app's own rows.
export default defineComponent("machineHistory");
