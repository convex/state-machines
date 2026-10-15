/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as functions from "../functions.js";
import type * as lib_letsBuildIt from "../lib/letsBuildIt.js";
import type * as lib_machine from "../lib/machine.js";
import type * as lib_mermaid from "../lib/mermaid.js";
import type * as machines from "../machines.js";
import type * as project from "../project.js";
import type * as projects from "../projects.js";
import type * as seed from "../seed.js";
import type * as states from "../states.js";
import type * as timers from "../timers.js";
import type * as version from "../version.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  functions: typeof functions;
  "lib/letsBuildIt": typeof lib_letsBuildIt;
  "lib/machine": typeof lib_machine;
  "lib/mermaid": typeof lib_mermaid;
  machines: typeof machines;
  project: typeof project;
  projects: typeof projects;
  seed: typeof seed;
  states: typeof states;
  timers: typeof timers;
  version: typeof version;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  machineStore: import("../machineStore/_generated/component.js").ComponentApi<"machineStore">;
};
