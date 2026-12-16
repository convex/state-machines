import { defineApp } from "convex/server";
import stateMachines from "@convex-dev/state-machines/convex.config.js";
import staticHosting from "@convex-dev/static-hosting/convex.config.js";

const app = defineApp({ httpPrefix: "/api" });
app.use(stateMachines);
app.use(staticHosting, { httpPrefix: "/" });
export default app;
