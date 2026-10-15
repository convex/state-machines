import { defineApp } from "convex/server";
import machineStore from "./machineStore/convex.config.js";

const app = defineApp();
// A copy of the root's machineStore component (../../convex/machineStore):
// each machine's history, request receipts and pending timers. Codegen
// writes into every component's _generated folder, so importing the root's
// copy would have this app's codegen rewrite files outside this folder.
app.use(machineStore);
export default app;
