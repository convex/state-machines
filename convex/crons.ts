import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

// Every five minutes, machines:failedTimers throws if a timer's delivery has
// failed (a receiver's bug, a create its start refused), so it shows in the
// logs and the dashboard without an operator asking.
const crons = cronJobs();
crons.interval("failed timers", { minutes: 5 }, internal.machines.failedTimers, {});
export default crons;
