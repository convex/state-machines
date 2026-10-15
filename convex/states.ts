import { v } from "convex/values";
import { machineTimer } from "./lib/machine";

// The Let's Build It machines' states, as plain Convex validators. schema.ts
// puts each union on its table as a field, and the machines (project.ts,
// version.ts) hold only the rules. One member per state, discriminated by
// `status`, with that state's own data, so a combination that makes no sense
// can't be stored: a project can't be `building` without its building
// version, and only `ready` and `editing` have a `current` one. Adding a
// state is adding a member here, and a deploy checks every row against it.

// A project's stage. It mostly follows its versions: a version's build
// ending is what moves a project out of `building` or `editing`.
export const projectStage = v.union(
  // Created, and nothing built yet.
  v.object({ status: v.literal("noApp") }),
  // The first version is building.
  v.object({ status: v.literal("building"), building: v.id("versions") }),
  // The first build failed or timed out, and its credits came back.
  v.object({ status: v.literal("failed"), lastBuild: v.id("versions") }),
  // A working app, and nothing building.
  v.object({ status: v.literal("ready"), current: v.id("versions") }),
  // An edit is building. The current version still works.
  v.object({
    status: v.literal("editing"),
    current: v.id("versions"),
    building: v.id("versions"),
  }),
  // Deleted. Nothing more can happen.
  v.object({ status: v.literal("deleted"), deletedAt: v.number() }),
);

// One version's build. A version has its own lifecycle, and it ends once.
export const versionBuild = v.union(
  // The watchdog's timeout is part of this state's data, so leaving the
  // state drops it.
  v.object({
    status: v.literal("building"),
    model: v.string(),
    timer: machineTimer,
  }),
  v.object({
    status: v.literal("ready"),
    model: v.string(),
    builtAt: v.number(),
  }),
  // The three ways a build can end without an app all gave its credits back.
  v.object({
    status: v.literal("failed"),
    model: v.string(),
    error: v.string(),
    refunded: v.number(),
  }),
  v.object({
    status: v.literal("timedOut"),
    model: v.string(),
    refunded: v.number(),
  }),
  v.object({ status: v.literal("cancelled"), refunded: v.number() }),
);
