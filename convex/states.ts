import { v } from "convex/values";
import { MODELS } from "./lib/letsBuildIt";

// The Let's Build It machines' states, as plain Convex validators. schema.ts
// puts each union on its table's `state` field, and the machines (project.ts,
// version.ts) hold only the rules. One member per state, tagged with `kind`,
// with that state's own data, so a combination that makes no sense can't be
// stored: a project can't be `building` without its building version, and
// only `ready` and `editing` have a `current` one. Adding a state is adding a
// member here, and a deploy checks every row against it.

// A project's stage. It mostly follows its versions: a version's build
// ending is what moves a project out of `building` or `editing`.
export const projectState = v.union(
  // Created, and nothing built yet.
  v.object({ kind: v.literal("noApp") }),
  // The first version is building.
  v.object({ kind: v.literal("building"), building: v.id("versions") }),
  // The first build failed or timed out, and its credits came back.
  v.object({ kind: v.literal("failed"), lastBuild: v.id("versions") }),
  // A working app, and nothing building.
  v.object({ kind: v.literal("ready"), current: v.id("versions") }),
  // An edit is building. The current version still works.
  v.object({ kind: v.literal("editing"), current: v.id("versions"), building: v.id("versions") }),
  // Deleted. Nothing more can happen.
  v.object({ kind: v.literal("deleted"), deletedAt: v.number() }),
);

// One version's build. It ends once. Its 20-second watchdog is the version
// machine's timer, kept in the library's machineTimers table, not here.
const model = v.union(...MODELS.map((name) => v.literal(name)));
export const versionState = v.union(
  v.object({ kind: v.literal("building"), model }),
  v.object({ kind: v.literal("ready"), model, builtAt: v.number() }),
  // The three ways a build can end without an app all gave its credits back.
  v.object({ kind: v.literal("failed"), model, error: v.string(), refunded: v.number() }),
  v.object({ kind: v.literal("timedOut"), model, refunded: v.number() }),
  v.object({ kind: v.literal("cancelled"), refunded: v.number() }),
);
