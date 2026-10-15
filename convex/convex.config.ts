import { defineApp } from "convex/server";
import machineHistory from "./history/convex.config.js";

const app = defineApp();
// Each machine's history, request receipts and stored manifests
// (convex/history). The machines' state stays in the app's own rows.
app.use(machineHistory);
export default app;
