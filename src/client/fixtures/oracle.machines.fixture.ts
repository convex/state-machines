import { componentsGeneric, makeFunctionReference, type FunctionReference } from "convex/server";
import type { ObjectType } from "convex/values";
import type { ComponentApi } from "../../component/_generated/component.js";
import { defineMachine, defineMachines, deliverEventArgs } from "../machine.js";
import schema from "./oracle.schema.fixture.js";

// Machines whose behaviour the sends oracle (sends.oracle.test.ts) scripts:
// for each row and event, whether the guard passes, which rows each link
// picks, and whether a create is refused or caught. The oracle sets `script`
// before each history and reads it again in its model. Two dots in the name,
// so none of this deploys.

const components = componentsGeneric() as unknown as { stateMachines: ComponentApi };

/** The links every working step sends, in this order: the order the oracle's model runs them. */
export const LINKS = [
  { machine: "cell", event: "HOP_R", onRefused: "rollback" },
  { machine: "tag", event: "MARK", onRefused: "rollback" },
  { machine: "cell", event: "HOP_I", onRefused: "ignore" },
  { machine: "cell", event: "SPROUT", onRefused: "rollback" },
] as const;
export type LinkEvent = (typeof LINKS)[number]["event"];

/** The sentences a refused caller gets: the role's and the guards'. */
export const WHY = { user: "Not your cell.", ready: "The cell has done enough.", welcome: "That cell isn't welcome." } as const;

export const script = {
  /** Rows whose `user` role check says no, by name. */
  denied: [] as string[],
  /** Rows whose birth the cell's start guard refuses, by name. */
  unwelcome: [] as string[],
  /** Rows whose effect's children the cell's start guard refuses: a child is named `<parent>/<parent's n>`. */
  barren: [] as string[],
  /** Rows whose effect catches its create's failure. */
  catching: [] as string[],
  /** `<row> <event>`: the guard `ready` passes while the cell's n is below this. Absent, it always passes. */
  caps: {} as Record<string, number>,
  /** `<row> <event> <link event>`: the rows, by name, that link picks when the row takes that event. */
  links: {} as Record<string, string[]>,
};
export function resetScript() {
  Object.assign(script, { denied: [], unwelcome: [], barren: [], catching: [], caps: {}, links: {} });
}

const parentOf = (name: string) => (name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : undefined);
const welcome = (name: string) => !script.unwelcome.includes(name) && !script.barren.includes(parentOf(name) ?? "");

// A step that works: open and held flip, every time, and each sends the four links.
const work = <const To extends "open" | "held">(to: To) => ({ to, guard: "ready", effect: "work", sends: LINKS }) as const;
const grow = <const To extends "open" | "held">(to: To) => ({ to, guard: "ready", effect: "grow", creates: { machine: "cell", event: "BORN" }, sends: LINKS }) as const;
const takes = <const To extends "open" | "held">(to: To) =>
  ({ GO: work(to), POKE: work(to), HOP_R: work(to), HOP_I: work(to), GROW: grow(to), SPROUT: grow(to), SHUT: { to: "shut", effect: "close" } }) as const;

export const cell = defineMachine(
  schema,
  {
    name: "cell",
    table: "cells",
    field: "cellState",
    callers: { user: WHY.user },
    events: { user: { MAKE: {}, GO: {}, GROW: {}, SHUT: {} }, server: { POKE: {} }, cell: { BORN: {}, HOP_R: {}, HOP_I: {}, SPROUT: {} } },
    guards: { welcome: WHY.welcome, ready: WHY.ready },
    states: {
      start: { on: { MAKE: { to: "open", guard: "welcome", effect: "begin" }, BORN: { to: "open", guard: "welcome", effect: "begin" } } },
      open: { on: takes("held") },
      held: { on: takes("open") },
      shut: {},
    },
  },
  {
    callers: { user: (_ctx, { row }) => !script.denied.includes(row.name) },
    guards: {
      welcome: (_ctx, { row }) => welcome(row.name),
      ready: (_ctx, { row, state, event }) => state.n < (script.caps[`${row.name} ${event.type}`] ?? Infinity),
    },
    effects: {
      begin: async (ctx, { row }) => {
        await ctx.db.insert("notes", { note: `born ${row.name}` });
        return { kind: "open", n: 0 };
      },
      work: async (ctx, { row, state, event, to }) => {
        await ctx.db.insert("notes", { note: `${row.name} ${event.type} ${state.n}` });
        return { kind: to, n: state.n + 1 } as never;
      },
      grow: async (ctx, { row, state, event, to, create }) => {
        await ctx.db.insert("notes", { note: `${row.name} ${event.type} ${state.n}` });
        const made = create(cell, { name: `${row.name}/${state.n}` }, { type: "BORN" });
        await (script.catching.includes(row.name) ? made.catch(() => null) : made);
        return { kind: to, n: state.n + 1 } as never;
      },
      close: async (_ctx, { state }) => ({ kind: "shut", n: state.n }),
    },
    links: {
      "cell.HOP_R": (args) => pick(args, "HOP_R"),
      "tag.MARK": (args) => pick(args, "MARK"),
      "cell.HOP_I": (args) => pick(args, "HOP_I"),
      "cell.SPROUT": (args) => pick(args, "SPROUT"),
    },
  },
);

// The rows a link picks: the script's names, as the rows that have them now. A name with no row picks none.
async function pick({ db, row, event }: { db: { query(table: "cells"): { collect(): Promise<{ _id: string; name: string }[]> } }; row: { name: string }; event: { type: string } }, link: LinkEvent) {
  const names = script.links[`${row.name} ${event.type} ${link}`] ?? [];
  const rows = await db.query("cells").collect();
  return names.flatMap((name) => rows.filter((each) => each.name === name).map((each) => each._id)) as never;
}

export const tag = defineMachine(
  schema,
  {
    name: "tag",
    table: "cells",
    field: "tagState",
    callers: { user: WHY.user },
    events: { user: { MAKE: {}, TAG: {} }, cell: { BORN: {}, MARK: {} } },
    states: {
      start: { on: { MAKE: { to: "plain" }, BORN: { to: "plain" } } },
      plain: { on: { TAG: { to: "marked" }, MARK: { to: "marked" } } },
      marked: {},
    },
  },
  { callers: { user: () => true } },
);

type DeliveryRef = FunctionReference<"mutation", "internal", ObjectType<typeof deliverEventArgs>>;
const ref = (name: string) => makeFunctionReference(`fixtures/oracle.machines.fixture:${name}`) as never;
export const oracleMachines = defineMachines(schema, [cell, tag], {
  component: components.stateMachines,
  functions: { deliverEvent: makeFunctionReference("fixtures/oracle.machines.fixture:deliverEvent") as unknown as DeliveryRef, findDueTimers: ref("findDueTimers"), deliverDueTimers: ref("deliverDueTimers") },
});
export const { deliverEvent, findDueTimers, deliverDueTimers } = oracleMachines.defineFunctions();
