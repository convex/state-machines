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
    lib: {
      history: FunctionReference<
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
            actor?: string;
            effects: Array<string>;
            event: string;
            from: string;
            machine: string;
            payload?: Record<string, any>;
            payloadHash: string;
            requestId?: string;
            rev: number;
            subject: string;
            to: string;
            version: string;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        },
        Name
      >;
      manifest: FunctionReference<
        "query",
        "internal",
        { machine: string; version: string },
        { manifest: any; version: string } | null,
        Name
      >;
      receipt: FunctionReference<
        "query",
        "internal",
        { machine: string; requestId: string; subject: string },
        { from: string; payloadHash: string; rev: number; to: string } | null,
        Name
      >;
      record: FunctionReference<
        "mutation",
        "internal",
        {
          actor?: string;
          effects: Array<string>;
          event: string;
          from: string;
          keep?: number;
          machine: string;
          payload?: Record<string, any>;
          payloadHash: string;
          requestId?: string;
          rev: number;
          subject: string;
          to: string;
          version: string;
        },
        null,
        Name
      >;
      registerManifest: FunctionReference<
        "mutation",
        "internal",
        { machine: string; manifest: any; version: string },
        { created: boolean },
        Name
      >;
      removeSubject: FunctionReference<
        "mutation",
        "internal",
        { machine: string; subject: string },
        { more: boolean; removed: number },
        Name
      >;
      versions: FunctionReference<
        "query",
        "internal",
        { machine: string },
        Array<{ storedAt: number; version: string }>,
        Name
      >;
    };
  };
