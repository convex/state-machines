import { defineApp } from "convex/server";
import machineHistory from "./history/convex.config.js";

const app = defineApp();
// The root's machineHistory component (history, request receipts, stored
// manifests), re-exported from ./history so codegen writes only in here.
app.use(machineHistory);
export default app;
