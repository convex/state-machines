import { defineApp } from "convex/server";
import machineStore from "./machineStore/convex.config.js";

const app = defineApp();
// The root's machineStore component (each machine's history, request
// receipts and pending timers), re-exported from ./machineStore so codegen
// writes only in here. The machines' state stays in the app's own rows.
app.use(machineStore);
export default app;
