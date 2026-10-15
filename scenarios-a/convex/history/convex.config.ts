import { defineComponent } from "convex/server";

// The root's machineHistory component (../../../convex/history), unchanged.
// Its schema and functions are re-exported next to this file, so this app's
// codegen writes its _generated folder here and not in the root.
export default defineComponent("machineHistory");
