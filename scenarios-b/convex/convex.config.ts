import { defineApp } from "convex/server";
import machineHistory from "./history/convex.config.js";

const app = defineApp();
// A copy of the root's machineHistory component (../../convex/history).
// Codegen writes into every component's _generated folder, so importing the
// root's copy would have this app's codegen rewrite files outside this folder.
app.use(machineHistory);
export default app;
