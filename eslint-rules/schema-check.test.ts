import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { describe, expect, test } from "vitest";
import fixtureSchema from "../convex/fixtures/schema.fixture";
import appSchema from "../convex/schema";
import { loadOwnership, type OwnedMachine } from "./ownership";
import { looseFields } from "./schema-check";

// The schema check (schema-check.ts) on the app's schema and the fixtures',
// then on the agent mistakes the lint rule's tests use.

const advice =
  "State-specific data goes in its state's member of the union (repeated with a shared spread if several states have it); if every state has it, make it a required field. Data that changes every few seconds (a live position) gets a table of its own, keyed by the row's ID. Only app data that's optional in every state goes in `allowed` in eslint-rules/schema-check.test.ts, with the reason";

// Paths that may stay optional or nullable, each with its reason: this
// check's eslint-disable. Nothing needs one today.
const allowed: Record<string, string> = {};

describe("the schema check", () => {
  test("the app's schema and the fixtures' have no loose fields next to a state union", async () => {
    const { machines } = await loadOwnership();
    const found = [...looseFields(appSchema, machines), ...looseFields(fixtureSchema, machines)];
    expect(found.filter((finding) => !(finding.path in allowed)), advice).toEqual([]);
    // An allowance for a field that's gone, or fixed, goes too.
    expect(Object.keys(allowed).filter((path) => !found.some((finding) => finding.path === path))).toEqual([]);
  });

  // The agent mistakes the lint rule's tests use, on real validators.
  const machines: OwnedMachine[] = [
    { id: "version", module: "convex/version.ts", export: "version", table: "versions", field: "state", owned: ["state"] },
  ];
  const versionState = v.union(
    v.object({ kind: v.literal("building"), model: v.string() }),
    v.object({ kind: v.literal("failed"), model: v.string(), error: v.string() }),
  );
  const paths = (tables: Parameters<typeof defineSchema>[0]) =>
    looseFields(defineSchema(tables), machines).map((finding) => finding.path);

  test("finds a loose field next to the union, however it's written", () => {
    const maybeError = () => v.optional(v.string());
    const audit = { failedAt: v.union(v.number(), v.null()) };
    expect(
      paths({
        versions: defineTable({
          projectId: v.id("projects"),
          state: versionState,
          errorMessage: maybeError(),
          ...audit,
          meta: v.object({ retries: v.optional(v.number()) }),
        }),
      }),
    ).toEqual(["versions.errorMessage", "versions.failedAt", "versions.meta.retries"]);
  });

  test("finds the state made optional, and a field optional in every state", () => {
    const loose = { note: v.optional(v.string()) };
    const projectState = v.union(
      v.object({ kind: v.literal("noApp"), ...loose }),
      v.object({ kind: v.literal("ready"), current: v.id("versions"), ...loose }),
    );
    expect(paths({ projects: defineTable({ name: v.string(), state: v.optional(projectState) }) })).toEqual([
      "projects.state",
      "projects.state.note",
    ]);
    expect(paths({ tickets: defineTable(v.union(v.object({ kind: v.literal("open"), title: v.optional(v.string()) }))) })).toEqual([
      "tickets.title",
    ]);
  });

  test("sees a union a helper builds, which the lint rule can't without types", () => {
    const states = (...names: string[]) => v.union(...names.map((name) => v.object({ kind: v.literal(name) })));
    expect(paths({ orders: defineTable({ state: states("open", "shipped"), trackingCode: v.optional(v.string()) }) })).toEqual([
      "orders.trackingCode",
    ]);
  });

  test("leaves per-state shapes, other tables, and what isn't optional alone", () => {
    expect(
      paths({
        accounts: defineTable({ name: v.string(), avatarUrl: v.optional(v.string()) }),
        tickets: defineTable(
          v.union(
            v.object({ kind: v.literal("open"), assignee: v.string() }),
            v.object({ kind: v.literal("closed"), assignee: v.optional(v.string()) }),
          ),
        ),
        // Known misses, as in the lint rule: none of these is optional,
        // but each can carry one state's data on every row.
        versions: defineTable({
          state: versionState,
          errorMessage: v.string(),
          errors: v.array(v.string()),
          extra: v.any(),
        }),
      }),
    ).toEqual([]);
  });
});
