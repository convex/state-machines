import { defineApp } from "convex/server";
import machineStore from "./machineStore/convex.config.js";

const app = defineApp();
// Each machine's history, request receipts and pending timers
// (convex/machineStore). The machines' state stays in the app's own rows.
app.use(machineStore);
export default app;
