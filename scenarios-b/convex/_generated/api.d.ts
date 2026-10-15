/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as booking_booking from "../booking/booking.js";
import type * as booking_functions from "../booking/functions.js";
import type * as booking_states from "../booking/states.js";
import type * as dispatch_delivery from "../dispatch/delivery.js";
import type * as dispatch_functions from "../dispatch/functions.js";
import type * as dispatch_states from "../dispatch/states.js";
import type * as followUps from "../followUps.js";
import type * as functions from "../functions.js";
import type * as kyc_functions from "../kyc/functions.js";
import type * as kyc_kyc from "../kyc/kyc.js";
import type * as kyc_parallel from "../kyc/parallel.js";
import type * as kyc_states from "../kyc/states.js";
import type * as lobby_functions from "../lobby/functions.js";
import type * as lobby_match from "../lobby/match.js";
import type * as lobby_player from "../lobby/player.js";
import type * as lobby_states from "../lobby/states.js";
import type * as machines from "../machines.js";
import type * as publishing_functions from "../publishing/functions.js";
import type * as publishing_post from "../publishing/post.js";
import type * as publishing_revision from "../publishing/revision.js";
import type * as publishing_states from "../publishing/states.js";
import type * as timers from "../timers.js";
import type * as workarounds from "../workarounds.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "booking/booking": typeof booking_booking;
  "booking/functions": typeof booking_functions;
  "booking/states": typeof booking_states;
  "dispatch/delivery": typeof dispatch_delivery;
  "dispatch/functions": typeof dispatch_functions;
  "dispatch/states": typeof dispatch_states;
  followUps: typeof followUps;
  functions: typeof functions;
  "kyc/functions": typeof kyc_functions;
  "kyc/kyc": typeof kyc_kyc;
  "kyc/parallel": typeof kyc_parallel;
  "kyc/states": typeof kyc_states;
  "lobby/functions": typeof lobby_functions;
  "lobby/match": typeof lobby_match;
  "lobby/player": typeof lobby_player;
  "lobby/states": typeof lobby_states;
  machines: typeof machines;
  "publishing/functions": typeof publishing_functions;
  "publishing/post": typeof publishing_post;
  "publishing/revision": typeof publishing_revision;
  "publishing/states": typeof publishing_states;
  timers: typeof timers;
  workarounds: typeof workarounds;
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
  machineHistory: import("../history/_generated/component.js").ComponentApi<"machineHistory">;
};
