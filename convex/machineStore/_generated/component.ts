/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    history: {
      forget: FunctionReference<
        "mutation",
        "internal",
        { machine: string; subject: string },
        null,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          machine: string;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          subject: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            _creationTime: number;
            _id: string;
            by?: string;
            event: string;
            from: string;
            machine: string;
            payload?: Record<string, any>;
            payloadHash?: string;
            refused?: string;
            requestId?: string;
            seq: number;
            subject: string;
            to: string;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        },
        Name
      >;
      receipt: FunctionReference<
        "query",
        "internal",
        { machine: string; requestId: string; subject: string },
        { from: string; payloadHash?: string; to: string } | null,
        Name
      >;
      record: FunctionReference<
        "mutation",
        "internal",
        {
          by?: string;
          event: string;
          from: string;
          keep?: number;
          machine: string;
          payload?: Record<string, any>;
          payloadHash?: string;
          refused?: string;
          requestId?: string;
          subject: string;
          to: string;
        },
        null,
        Name
      >;
    };
    timers: {
      list: FunctionReference<
        "query",
        "internal",
        { machine: string; subject: string },
        Array<{
          attempt: number;
          dueAt: number;
          error?: string;
          event: string;
          job?: string;
        }>,
        Name
      >;
      sync: FunctionReference<
        "mutation",
        "internal",
        {
          add: Array<{
            attempt: number;
            dueAt: number;
            error?: string;
            event: string;
            job?: string;
          }>;
          machine: string;
          remove: "all" | Array<string>;
          subject: string;
        },
        Array<{
          attempt: number;
          dueAt: number;
          error?: string;
          event: string;
          job?: string;
        }>,
        Name
      >;
    };
  };
