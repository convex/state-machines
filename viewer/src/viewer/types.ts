// What the viewer's functions return (the library's src/client/viewer.ts and
// machine.ts), copied here so this folder builds on its own. The library is
// the source: when its types change, these follow.
import type { ConvexReactClient } from "convex/react";
import type { FunctionReference } from "convex/server";

export type Manifest = {
  name: string;
  /** What it's for, in plain words. Each `description` is the rules' own, and left out where they have none. */
  description?: string;
  table: string;
  field: string;
  history: boolean;
  states: { kind: string; description?: string; data: string[]; fields?: { name: string; type: string; optional: boolean }[]; final: boolean; timers: { event: string; after?: number; at?: string; description?: string }[] }[];
  /** `fields`: its payload's names ("name?" if optional). `payload`: the same with types, from a newer library. */
  events: { type: string; from: string; fields: string[]; payload?: { name: string; type: string; optional: boolean }[] }[];
  callers: Record<string, string>;
  guards: Record<string, string>;
  transitions: Transition[];
};
export type Transition = {
  from: string;
  event: string;
  to: string | null;
  guards: string[];
  effect?: string;
  jobs?: string[];
  sends: { machine: string; event: string; onRefused: "rollback" | "ignore" }[];
  creates: { machine: string; event: string }[];
  order?: { index: number; of: number };
  description?: string;
};

export type SurveyedEvent = {
  event: string;
  from: string;
  to: string | null;
  allowed: boolean | "needs_input" | "needs_sender";
  code?: string;
  reasons: string[];
  guards: { guard: string; passed: boolean }[];
  fields: string[];
  via?: string;
};
export type Survey = { kind: string; state: { kind: string } & Record<string, unknown>; events: SurveyedEvent[]; timers: Timer[] };
export type Timer = { event: string; dueAt: number };
export type HistoryEntry = { kind: "step" | "refused" | "ignored" | "purged"; event: string; from: string; to: string; by: string; reasons: string[]; at: number };

export type Field = { name: string; type: "string" | "number" | "boolean" | "id" | "choice" | "json"; optional: boolean; table?: string; options?: string[] };
export type TableInfo = { table: string; machines: string[]; parent: { table: string; field: string | null } | null; fields: Field[] };
export type Details = { indexed: boolean; payloads: Record<string, Field[]>; ids: Record<string, Record<string, string>> };
export type Overview = { send: boolean; machines: Manifest[]; tables: TableInfo[]; details: Record<string, Details> };
export type Counts = { counts: Record<string, number>; capped: boolean; limit: number; indexed: boolean };
export type RowSummary = {
  table: string;
  id: string;
  createdAt: number;
  fields: Record<string, string | number | boolean | null>;
  /** `name`: a name-like string in the state's data, for a row whose name lives in its state. */
  states: Record<string, { kind: string; timers: Timer[]; since?: number; name?: string }>;
};
export type Rows = { rows: RowSummary[]; more: boolean; capped: boolean };
export type RowView = {
  summary: RowSummary;
  doc: Record<string, unknown>;
  machines: { machine: string; survey: Survey | null; problem?: string; history: HistoryEntry[]; historyMore: boolean }[];
  parent: RowSummary | null;
  children: ({ table: string; field: string } & Rows)[];
};
export type SendResult = { status: "done"; from: string; to: string; created: Record<string, string[]> } | { status: "rejected"; code: string; reasons: string[] };
export type CreateResult = { status: "done"; id: string; from: "start"; to: string } | { status: "rejected"; code: string; reasons: string[] };

/** The app's functions that wrap the catalog's `machines.defineViewer(...)` handlers. Without `sendEvent`, the page only reads. */
export type ViewerFunctions = {
  getOverview: FunctionReference<"query">;
  countRowsByState: FunctionReference<"query">;
  listRows: FunctionReference<"query">;
  findRow: FunctionReference<"query">;
  sendEvent?: FunctionReference<"mutation">;
  createRow?: FunctionReference<"mutation">;
};

/**
 * Optional. With none, names are the tables' own, a row is named by its `name`-like field, every table
 * is an ordinary entity, and each machine's happy path is guessed from its state names.
 *
 *   config={{
 *     tables: { projects: { name: "Games", label: "name" } },
 *     machines: { project: { path: ["noApp", "building", "ready"] } },
 *   }}
 */
export type ViewerConfig = {
  /**
   * The settings' defaults, before the person picks their own (which are kept in localStorage and win).
   * `detail`: "quiet" shows only what's needed, "detailed" every arrow, guard, timer and state's data.
   * `direction`: the happy path runs "horizontal" (left to right) or "vertical" (top to bottom).
   * `theme`: "system", "dark" or "light". `side`: the side panel's width in px.
   */
  settings?: Partial<ViewerSettings>;
  /**
   * By machine name. `path`: the happy path, as state kinds in order, drawn left to right along the
   * middle. Without it the layout guesses: the longest run from the first state through states whose
   * names don't read as going wrong ("failed", "cancelled", "suspended"...). Kinds it doesn't know are skipped.
   */
  machines?: Record<string, { path?: string[] }>;
  tables?: Record<
    string,
    {
      /** What the type is called: "Games" for `projects`. */
      name?: string;
      /** A row's name: a field, or a function of the row's summary. */
      label?: string | ((row: RowSummary) => string);
      /** A system-level table (settings, a job queue): listed above the entities. */
      system?: boolean;
      /** Lower comes first. */
      order?: number;
    }
  >;
};
export type ViewerSettings = { detail: "quiet" | "detailed"; direction: "horizontal" | "vertical"; theme: "system" | "dark" | "light"; side: number };
/** `client`: left out, the viewer uses the app's own ConvexProvider. */
export type ViewerProps = { client?: ConvexReactClient; functions: ViewerFunctions; config?: ViewerConfig };
