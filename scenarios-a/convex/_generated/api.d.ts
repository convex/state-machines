/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as approval_approval from "../approval/approval.js";
import type * as approval_approvals from "../approval/approvals.js";
import type * as approval_review from "../approval/review.js";
import type * as approval_states from "../approval/states.js";
import type * as functions from "../functions.js";
import type * as job_job from "../job/job.js";
import type * as job_jobs from "../job/jobs.js";
import type * as job_states from "../job/states.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_dueAt from "../lib/dueAt.js";
import type * as lib_oneOf from "../lib/oneOf.js";
import type * as machines from "../machines.js";
import type * as order_fulfilment from "../order/fulfilment.js";
import type * as order_orders from "../order/orders.js";
import type * as order_payment from "../order/payment.js";
import type * as order_provider from "../order/provider.js";
import type * as order_states from "../order/states.js";
import type * as order_stock from "../order/stock.js";
import type * as subscription_provider from "../subscription/provider.js";
import type * as subscription_states from "../subscription/states.js";
import type * as subscription_subscription from "../subscription/subscription.js";
import type * as subscription_subscriptions from "../subscription/subscriptions.js";
import type * as ticket_states from "../ticket/states.js";
import type * as ticket_ticket from "../ticket/ticket.js";
import type * as ticket_tickets from "../ticket/tickets.js";
import type * as timers from "../timers.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "approval/approval": typeof approval_approval;
  "approval/approvals": typeof approval_approvals;
  "approval/review": typeof approval_review;
  "approval/states": typeof approval_states;
  functions: typeof functions;
  "job/job": typeof job_job;
  "job/jobs": typeof job_jobs;
  "job/states": typeof job_states;
  "lib/auth": typeof lib_auth;
  "lib/dueAt": typeof lib_dueAt;
  "lib/oneOf": typeof lib_oneOf;
  machines: typeof machines;
  "order/fulfilment": typeof order_fulfilment;
  "order/orders": typeof order_orders;
  "order/payment": typeof order_payment;
  "order/provider": typeof order_provider;
  "order/states": typeof order_states;
  "order/stock": typeof order_stock;
  "subscription/provider": typeof subscription_provider;
  "subscription/states": typeof subscription_states;
  "subscription/subscription": typeof subscription_subscription;
  "subscription/subscriptions": typeof subscription_subscriptions;
  "ticket/states": typeof ticket_states;
  "ticket/ticket": typeof ticket_ticket;
  "ticket/tickets": typeof ticket_tickets;
  timers: typeof timers;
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
