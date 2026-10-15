// Convex-native state machines, v3.
//
// A machine's states are a union in the app's schema, one member per state,
// tagged with `kind`, each with only that state's data. It sits on a field
// named `state`, or `<name>State` when a row holds several machines. Nothing
// else about the machine is on the row. The machine holds the rules: the
// events each state takes (guarded, with effects), its timers, and the links
// to other machines. Everything runs in the caller's own transaction:
//
//   create(ctx, doc)          insert a row in a start state, and arm its timers
//   send(ctx, id, event)      decide, run the effect, write the state, timers, history, links
//   inspect(ctx, id)          decide only, for every caller event: what can happen, and why not
//
// `decide` is the one code path both send and inspect use, so a button the
// page offers is the step the server takes (LBI #635).
import {
  makeFunctionReference,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  type GenericDataModel,
  type GenericDatabaseWriter,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type SchemaDefinition,
  type TableNamesInDataModel,
  type WithoutSystemFields,
} from "convex/server";
import {
  ConvexError,
  v,
  type GenericId,
  type ObjectType,
  type PropertyValidators,
  type Validator,
  type Value,
} from "convex/values";
import type { ComponentApi } from "../machineStore/_generated/component.js";

// ------------------------------------------------------------------- Rules

export type Transition = {
  /** The state it goes to. Leave it out to stay put. */
  to?: string;
  /** Named guards, checked in order. All must pass. */
  guard?: string | readonly string[];
  /** Does the step's side effects and returns the next state's data. */
  effect?: string;
  /** The links its effect may send, as "machine.EVENT". */
  sends?: string | readonly string[];
  /** The machines its effect may create rows for. */
  creates?: string | readonly string[];
  label?: string;
};
type OnRules = Record<string, Transition | readonly Transition[]>;
/** Sends the state its event a fixed time after it's entered, or at a time in its data. */
export type TimerRule = { after: number } | { at: string };
export type Rules = {
  name: string;
  table: string;
  /** The union field: `state` (the default), or `<name>State` when a row holds several machines. */
  field?: string;
  /** The states `create` may start a row in. */
  initial: string | readonly string[];
  /** Events by who may send them: `public`, `server`, or another machine's name. */
  events: Record<string, Record<string, PropertyValidators>>;
  /** Each guard's "why not". */
  guards?: Record<string, string>;
  groups?: Record<string, { label?: string; states: readonly string[]; on?: OnRules }>;
  states: Record<string, { label?: string; timers?: Record<string, TimerRule>; on?: OnRules }>;
};

// ----------------------------------------------- Types read off the schema

type DM0 = GenericDataModel;
type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;
type Item<T> = T extends readonly (infer U)[] ? U : T;
type NameOf<C> = C extends { name: infer N extends string } ? N : string;
type TableOf<C> = C extends { table: infer T extends string } ? T : never;
type FieldOf<C> = C extends { field: infer F extends string } ? F : "state";
type InitialOf<C> = Item<C extends { initial: infer I } ? I : never>;
type DocOf<DM extends DM0, C> =
  TableOf<C> extends TableNamesInDataModel<DM> ? DocumentByName<DM, TableOf<C>> : never;
/** The machine's union: the value of its state field. */
export type StateOf<DM extends DM0, C> = DocOf<DM, C>[FieldOf<C> & keyof DocOf<DM, C>];
export type KindOf<DM extends DM0, C> =
  StateOf<DM, C> extends infer U ? (U extends { kind: infer K extends string } ? K : never) : never;
type Member<DM extends DM0, C, K> = Extract<StateOf<DM, C>, { kind: K }>;
/** A state's own data: what an effect returns to enter it. */
export type DataOf<DM extends DM0, C, K> = K extends unknown ? Expand<Omit<Member<DM, C, K>, "kind">> : never;
type HasData<DM extends DM0, C, K> = [keyof DataOf<DM, C, K>] extends [never] ? false : true;

type EventsOf<C> = C extends { events: infer E } ? E : {};
type StatesOf<C> = C extends { states: infer S } ? S : {};
type GroupsOf<C> = C extends { groups: infer G } ? G : {};
type OnOf<R> = R extends { on: infer O } ? O : {};
type TimersOf<R> = R extends { timers: infer T } ? T : {};
type MembersOf<G> = G extends { states: readonly (infer S)[] } ? S : never;

type EventUnion<P> = {
  [K in keyof P & string]: Expand<{ type: K } & (P[K] extends PropertyValidators ? ObjectType<P[K]> : {})>;
}[keyof P & string];
/** The events `caller` may send: "public", "server", or a machine's name. */
export type EventFrom<C, Caller> = Caller extends keyof EventsOf<C> ? EventUnion<EventsOf<C>[Caller]> : never;
/** What callers may send: public events, and from internal mutations, server events. */
export type CallerEvent<C> = EventFrom<C, "public"> | EventFrom<C, "server">;
type EventNames<C> = { [K in keyof EventsOf<C>]: keyof EventsOf<C>[K] & string }[keyof EventsOf<C>];
type TimerNames<C> = { [S in keyof StatesOf<C>]: keyof TimersOf<StatesOf<C>[S]> & string }[keyof StatesOf<C>];
type AnyEvent<C> =
  | { [K in keyof EventsOf<C>]: EventUnion<EventsOf<C>[K]> }[keyof EventsOf<C>]
  | (TimerNames<C> extends infer N ? (N extends string ? { type: N } : never) : never);

// Where a guard or an effect is named, so its code gets the state narrowed
// to the states it runs in, the event to the events it runs on, and (for an
// effect) the data of the state it enters as its return type.
type Stay = "(stays)";
type UsesIn<O, From, Key extends string, N> = {
  [E in keyof O]: Item<O[E]> extends infer T
    ? T extends Record<Key, infer V>
      ? N extends Item<V>
        ? { from: From; event: E; to: T extends { to: infer To } ? To : Stay }
        : never
      : never
    : never;
}[keyof O];
type Uses<C, Key extends string, N> =
  | { [S in keyof StatesOf<C>]: UsesIn<OnOf<StatesOf<C>[S]>, S, Key, N> }[keyof StatesOf<C>]
  | { [G in keyof GroupsOf<C>]: UsesIn<OnOf<GroupsOf<C>[G]>, MembersOf<GroupsOf<C>[G]>, Key, N> }[keyof GroupsOf<C>];
type NamesIn<O, Key extends string> = {
  [E in keyof O]: Item<O[E]> extends infer T ? (T extends Record<Key, infer V> ? Item<V> : never) : never;
}[keyof O];
type GuardNames<C> = keyof (C extends { guards: infer G } ? G : {}) & string;
type EffectNames<C> =
  | { [S in keyof StatesOf<C>]: NamesIn<OnOf<StatesOf<C>[S]>, "effect"> }[keyof StatesOf<C>]
  | { [G in keyof GroupsOf<C>]: NamesIn<OnOf<GroupsOf<C>[G]>, "effect"> }[keyof GroupsOf<C>];

type FromOf<U> = U extends { from: infer F } ? F : never;
type ToOf<U> = U extends { from: infer F; to: infer T } ? (T extends Stay ? F : T) : never;
type Returns<DM extends DM0, C, U> = U extends { from: infer F; to: infer T }
  ? T extends Stay
    ? Partial<DataOf<DM, C, F>> | void
    : HasData<DM, C, T> extends true
      ? DataOf<DM, C, T>
      : void
  : never;

type StepArgs<DM extends DM0, C, U> = {
  id: GenericId<TableOf<C>>;
  row: DocOf<DM, C>;
  /** Narrowed to the states this runs in: `state.building` while building. */
  state: Member<DM, C, FromOf<U>>;
  /** Narrowed to the events this runs on. */
  event: Extract<AnyEvent<C>, { type: U extends { event: infer E } ? E : never }>;
};

type AnyMachine = { readonly "~types": { rules: unknown; table: string } };
type IdOf<M> = M extends { "~types": { table: infer T extends string } } ? GenericId<T> : never;
type RulesOf<M> = M extends { "~types": { rules: infer R } } ? R : never;
/** Queues a link to another machine's row(s), delivered once this step's row is saved. */
export type LinkSend<From extends string> = <M extends AnyMachine>(
  machine: M,
  to: IdOf<M> | readonly IdOf<M>[],
  event: EventFrom<RulesOf<M>, From>,
) => void;

export type GuardFn<DM extends DM0, C, N> = (
  ctx: GenericQueryCtx<DM>,
  args: StepArgs<DM, C, Uses<C, "guard", N>>,
) => boolean | Promise<boolean>;
export type EffectFn<DM extends DM0, C, N> = (
  ctx: AppCtx<DM>,
  args: StepArgs<DM, C, Uses<C, "effect", N>> & { to: ToOf<Uses<C, "effect", N>>; send: LinkSend<NameOf<C>> },
) => Promise<Returns<DM, C, Uses<C, "effect", N>>>;

export type Implementation<DM extends DM0, C> = ([GuardNames<C>] extends [never]
  ? { guards?: {} }
  : { guards: { [N in GuardNames<C>]: GuardFn<DM, C, N> } }) &
  ([EffectNames<C>] extends [never]
    ? { effects?: {} }
    : { effects: { [N in EffectNames<C> & string]: EffectFn<DM, C, N> } }) & {
    /** One row per step in the machineStore component, which are also the receipts for request IDs. */
    history?: {
      /** Keep the newest N rows per row. Default: all. */
      keep?: number;
      /** Payload fields worth keeping, from callers' events. Nothing is kept unless picked. */
      payload?: (event: CallerEvent<C>) => Record<string, Value> | undefined;
    };
  };

// --------------------------------------------- Checking the rules' types

// `defineMachine` infers the rules as one literal type, C, then checks C
// against this mirror of itself. Where something's wrong the mirror holds a
// sentence, so the error lands on that property and reads as a reason.
type Fine<Problem> = [Problem] extends [never] ? unknown : Problem;
type First<Ps extends unknown[]> = Ps extends [infer H, ...infer R] ? ([H] extends [never] ? First<R> : H) : never;
type Each<X, Message extends string> = X extends string ? `${X}${Message}` : never;
// A string option's reason is an object: two string literals intersect to never.
type Is<X, Allowed, Problem extends string> = [X] extends [Allowed] ? unknown : { problem: Problem };

type TransitionCheck<DM extends DM0, C, T> = Fine<
  First<
    [
      Each<Exclude<keyof T, keyof Transition>, " isn't a transition option">,
      T extends { to: infer To }
        ? To extends KindOf<DM, C>
          ? T extends { effect: string }
            ? never
            : HasData<DM, C, To> extends true
              ? `${To} has data, so entering it needs an effect that returns it`
              : never
          : `${To & string} isn't a state in the schema's union`
        : never,
      T extends { guard: infer G } ? Each<Exclude<Item<G>, GuardNames<C>>, " isn't declared in guards"> : never,
      T extends { sends: infer S } ? Each<Exclude<Item<S>, `${string}.${string}`>, ` should be "machine.EVENT"`> : never,
    ]
  >
>;
// A list maps through a type parameter, so a tuple stays a tuple (v2's bug).
type ListCheck<DM extends DM0, C, L extends readonly unknown[]> = { [I in keyof L]: TransitionCheck<DM, C, L[I]> };
type OnCheck<DM extends DM0, C, O, Timers extends string> = {
  [E in keyof O]: E extends EventNames<C> | Timers
    ? O[E] extends infer L extends readonly unknown[]
      ? ListCheck<DM, C, L>
      : TransitionCheck<DM, C, O[E]>
    : `${E & string} isn't one of this machine's events, or a timer of this state`;
};
type NumberFields<D> = { [F in keyof D]-?: D[F] extends number ? F : never }[keyof D];
type StateCheck<DM extends DM0, C, K, R> = {
  label?: string;
  timers?: {
    [T in keyof TimersOf<R>]: TimersOf<R>[T] extends { at: infer F }
      ? { at: Is<F, NumberFields<DataOf<DM, C, K>>, "not a number field of this state's data"> }
      : { after: number };
  };
  on?: OnCheck<DM, C, OnOf<R>, keyof TimersOf<R> & string>;
};
type StateFieldsOf<DM extends DM0, T> =
  T extends TableNamesInDataModel<DM>
    ? {
        [F in keyof DocumentByName<DM, T>]: F extends "state" | `${string}State`
          ? DocumentByName<DM, T>[F] extends { kind: string }
            ? F
            : never
          : never;
      }[keyof DocumentByName<DM, T>] &
        string
    : never;

export type Validate<DM extends DM0, C> = {
  table: Is<TableOf<C>, TableNamesInDataModel<DM>, "not a table in the schema">;
  field?: Is<FieldOf<C>, StateFieldsOf<DM, TableOf<C>>, "not `state` or `<name>State` holding a union tagged with `kind`">;
  initial: Is<InitialOf<C>, KindOf<DM, C>, "not a state in the schema's union">;
  groups?: {
    [G in keyof GroupsOf<C>]: {
      label?: string;
      states: readonly KindOf<DM, C>[];
      on?: OnCheck<DM, C, OnOf<GroupsOf<C>[G]>, TimerNames<C>>;
    };
  };
  // Every state in the union, and nothing else.
  states: { [K in KindOf<DM, C>]: StateCheck<DM, C, K, K extends keyof StatesOf<C> ? StatesOf<C>[K] : {}> } & {
    [K in Exclude<keyof StatesOf<C>, KindOf<DM, C>>]: "not a state in the schema's union";
  };
};

// ------------------------------------------------------ The write guard

type OwnedOf<DM extends DM0, T> = StateFieldsOf<DM, T>;
/** `ctx.db` for app mutations: writing a machine's state is a compile error, and a runtime one. */
export type GuardedDb<DM extends DM0> = Omit<GenericDatabaseWriter<DM>, "insert" | "patch" | "replace"> & {
  insert<T extends TableNamesInDataModel<DM>>(
    table: [OwnedOf<DM, T>] extends [never] ? T : `${T} rows hold a machine's state: create them with its create()`,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<GenericId<T>>;
  patch<T extends TableNamesInDataModel<DM>>(
    table: T,
    id: GenericId<T>,
    value: Partial<Omit<DocumentByName<DM, T>, "_id" | "_creationTime" | OwnedOf<DM, T>>> & {
      [K in OwnedOf<DM, T>]?: `${K} belongs to a machine: send it an event`;
    },
  ): Promise<void>;
  replace<T extends TableNamesInDataModel<DM>>(
    table: [OwnedOf<DM, T>] extends [never] ? T : `${T} rows hold a machine's state: patch the app's fields instead`,
    id: GenericId<T>,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<void>;
};
/** The ctx app mutations and effects get. */
export type AppCtx<DM extends DM0> = Omit<GenericMutationCtx<DM>, "db"> & { db: GuardedDb<DM> };
/** Only the app's internalMutation (convex/functions.ts) carries this, so only it can send server events. */
export const SERVER: unique symbol = Symbol.for("convex-machines.server");
export type ServerMark = { readonly [SERVER]: true };

// ---------------------------------------------------------- The machine

type StepCtx<DM extends DM0> = Omit<GenericMutationCtx<DM>, "db"> & { db: object };
type ReadCtx<DM extends DM0> = Omit<GenericQueryCtx<DM>, "db"> & { db: object };

export type SendOptions<S> = {
  /** A retry with the same ID returns the first result instead of running again. Needs history. */
  requestId?: string;
  /** The state the caller last saw. If the row's state differs, the step is refused as stale. */
  expectedState?: S;
};
/** A link's delivery, and what the receiving machine did with it. */
export type Link = {
  machine: string;
  id: string;
  event: string;
  status: "done" | "rejected";
  to?: string;
  reasons?: string[];
};
export type SendResult<K extends string = string> =
  | { status: "done"; from: K; to: K; created: { machine: string; id: string }[]; sent: Link[] }
  | { status: "duplicate"; from: K; to: K }
  | { status: "rejected"; code: "not_accepted" | "guard_blocked"; reasons: string[] }
  | { status: "stale" };
export type NextStep<E extends string = string, K extends string = string> = {
  event: E;
  caller: "public" | "server";
  label: string;
  /** Where it would go; null: stays put. */
  to: K | null;
  /** "needs_input": the event has a payload, and none was given to try. */
  allowed: true | false | "needs_input";
  code?: "not_accepted" | "guard_blocked";
  reasons: string[];
};
export type Inspection<E extends string = string, K extends string = string> = {
  kind: K;
  label: string;
  /** One entry per caller event, so every button has an answer. */
  events: NextStep<E, K>[];
  timers: { event: string; dueAt: number; attempt: number; error?: string; stuck: boolean }[];
};

type CreateDoc<DM extends DM0, C> = Expand<
  Omit<WithoutSystemFields<DocOf<DM, C>>, FieldOf<C>> & { [F in FieldOf<C>]: Member<DM, C, InitialOf<C>> }
>;

export type Machine<DM extends DM0, C> = {
  readonly name: NameOf<C>;
  readonly table: TableOf<C>;
  readonly field: FieldOf<C>;
  readonly manifest: Manifest;
  /** The events a public endpoint may take, as a validator. */
  readonly publicEvents: Validator<EventFrom<C, "public">, "required", string>;
  /** Public and server events: what an internal mutation may take. */
  readonly serverEvents: Validator<CallerEvent<C>, "required", string>;
  /** Inserts the row, every machine's state on it in one of its start states, and arms their timers. */
  create(ctx: StepCtx<DM>, doc: CreateDoc<DM, C>): Promise<GenericId<TableOf<C>>>;
  /** A server event needs the ctx of the app's internalMutation. */
  send<E extends CallerEvent<C>>(
    ctx: [E] extends [EventFrom<C, "public">] ? StepCtx<DM> : StepCtx<DM> & ServerMark,
    id: GenericId<TableOf<C>>,
    event: E,
    options?: SendOptions<StateOf<DM, C>>,
  ): Promise<SendResult<KindOf<DM, C>>>;
  /** What each caller event would do now, and why not. Pass events to try ones with payloads. */
  inspect(
    ctx: ReadCtx<DM>,
    id: GenericId<TableOf<C>>,
    events?: CallerEvent<C>[],
  ): Promise<Inspection<CallerEvent<C> extends { type: infer T extends string } ? T : never, KindOf<DM, C>> | null>;
  /** Deletes the row, with its pending timers and its history. */
  remove(ctx: StepCtx<DM>, id: GenericId<TableOf<C>>): Promise<void>;
  /** The code behind each name. Tests can spy on one here. */
  readonly implementation: Implementation<DM, C>;
  readonly "~types": { rules: C; table: TableOf<C>; state: StateOf<DM, C>; kind: KindOf<DM, C> };
};

/** Read straight off the rules and the schema's validator, for diagrams and checks. */
export type Manifest = {
  name: string;
  table: string;
  field: string;
  initial: string[];
  states: {
    kind: string;
    label: string;
    /** The member's own data fields. */
    data: string[];
    final: boolean;
    timers: { event: string; after?: number; at?: string }[];
  }[];
  groups: { name: string; label: string; states: string[] }[];
  /** Every event, and who may send it: "public", "server", or a machine. */
  events: { type: string; from: string }[];
  guards: Record<string, string>;
  transitions: {
    /** A state, or a group whose every state has it. */
    from: string;
    group: boolean;
    event: string;
    /** null: stays put. */
    to: string | null;
    guards: string[];
    effect?: string;
    sends: string[];
    creates: string[];
    label?: string;
  }[];
};

export type ErrorCode =
  | "NOT_FOUND"
  | "INVALID_EVENT"
  | "SERVER_EVENT"
  | "SEND_IN_EFFECT"
  | "UNDECLARED_SEND"
  | "UNDECLARED_CREATE"
  | "NOT_A_START"
  | "UNKNOWN_STATE"
  | "UNKNOWN_MACHINE"
  | "LINK_DEPTH"
  | "NO_HISTORY"
  | "REQUEST_ID_REUSED"
  | "STATE_WRITE_OUTSIDE_MACHINE";

export function fail(code: ErrorCode, message: string): never {
  throw new ConvexError({ code, message });
}

// ----------------------------------------------------------------- Runtime

type Loose = Record<string, unknown>;
type State = Loose & { kind: string };
type Event = Loose & { type: string };
type AnyCtx = GenericMutationCtx<DM0>;
type Db = GenericDatabaseWriter<DM0>;
type AnyValidator = { kind: string; isOptional: string; fields?: Record<string, AnyValidator>; members?: AnyValidator[]; value?: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any schema, as convex/server types it
type AnySchema = SchemaDefinition<any, boolean>;

const MAX_LINK_DEPTH = 8;
const TIMER_ATTEMPTS = 5;
const TIMER_BACKOFF_MS = 1_000;

const list = <T>(value: T | readonly T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? [...(value as T[])] : [value as T];
const dropUndefined = (value: Loose) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));

// The library writes through the raw db. A guarded db keeps it here.
const RAW = Symbol.for("convex-machines.rawDb");
const raw = (ctx: { db: unknown }): Db => ((ctx.db as Loose)[RAW as unknown as string] as Db | undefined) ?? (ctx.db as Db);

// The step whose effect is running, per transaction (keyed by its raw db),
// so `create` and `send` called from an effect can be checked and recorded.
type ActiveStep = {
  machine: string;
  event: string;
  sends: string[];
  creates: string[];
  queued: { target: Runtime; ids: string[]; event: Event }[];
  created: { machine: string; id: string }[];
};
const activeSteps = new WeakMap<object, ActiveStep[]>();
const stepsOf = (db: Db) => activeSteps.get(db) ?? activeSteps.set(db, []).get(db)!;

/** JSON with sorted keys, so equal values print the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Loose)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Loose)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** cyrb53: a small stable hash, to tell events apart without storing them. */
export function hash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** A union of objects each tagged `kind: v.literal(...)`, as kind -> member. */
function stateUnion(validator: AnyValidator | undefined): Map<string, AnyValidator> | null {
  if (validator?.kind !== "union" || validator.isOptional === "optional" || !validator.members?.length) return null;
  const members = new Map<string, AnyValidator>();
  for (const member of validator.members) {
    const kind = member.fields?.kind;
    if (member.kind !== "object" || kind?.kind !== "literal" || typeof kind.value !== "string") return null;
    members.set(kind.value, member);
  }
  return members;
}

/** Each table's state fields: `state` or `<name>State`, holding a union tagged with `kind`. */
function stateFields(schema: AnySchema): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [table, definition] of Object.entries(schema.tables as Record<string, { validator: AnyValidator }>)) {
    const fields = Object.entries(definition.validator.fields ?? {})
      .filter(([name, validator]) => (name === "state" || name.endsWith("State")) && stateUnion(validator))
      .map(([name]) => name);
    if (fields.length) found.set(table, fields);
  }
  return found;
}

function guardDb(db: Db, owned: Map<string, string[]>): Db {
  const tableOf = (id: string) => [...owned.keys()].find((table) => db.normalizeId(table as never, id) !== null);
  const refuse = (table: string, fields: string[], advice: string): never =>
    fail("STATE_WRITE_OUTSIDE_MACHINE", `${fields.map((field) => `${table}.${field}`).join(", ")} belongs to a machine. ${advice}`);
  // Both forms: (table, id, value) and the older (id, value).
  const split = (args: unknown[]) =>
    args.length >= 3
      ? { table: args[0] as string, value: args[2] as Loose }
      : { table: tableOf(args[0] as string), value: args[1] as Loose };
  return {
    [RAW]: db,
    get: db.get.bind(db),
    query: db.query.bind(db),
    normalizeId: db.normalizeId.bind(db),
    system: db.system,
    delete: db.delete.bind(db),
    async insert(table: string, value: Loose) {
      if (owned.has(table)) refuse(table, owned.get(table)!, "Create the row with its machine's create().");
      return await db.insert(table as never, value as never);
    },
    async patch(...args: unknown[]) {
      const { table, value } = split(args);
      const written = table ? (owned.get(table) ?? []).filter((field) => field in value) : [];
      if (written.length) refuse(table!, written, "Send the machine an event instead.");
      return await (db.patch as (...rest: unknown[]) => Promise<void>)(...args);
    },
    async replace(...args: unknown[]) {
      const { table } = split(args);
      if (table && owned.has(table)) refuse(table, owned.get(table)!, "Patch the app's own fields instead.");
      return await (db.replace as (...rest: unknown[]) => Promise<void>)(...args);
    },
  } as unknown as Db;
}

// Guards get a db with no write methods, so a guard can't write by accident.
const readOnly = (ctx: { db: unknown; auth: unknown }, db: Db) =>
  ({
    db: { get: db.get.bind(db), query: db.query.bind(db), normalizeId: db.normalizeId.bind(db), system: db.system },
    auth: ctx.auth,
  }) as unknown as GenericQueryCtx<DM0>;

// Cancelling a job that's running would cancel what it schedules, so only pending ones.
async function cancelIfPending(ctx: AnyCtx, job: string) {
  const scheduled = await ctx.db.system.get(job as GenericId<"_scheduled_functions">);
  if (scheduled?.state.kind === "pending") await ctx.scheduler.cancel(scheduled._id);
}

const messageOf = (error: unknown) =>
  error instanceof ConvexError
    ? String((error.data as { message?: string }).message ?? error.data)
    : error instanceof Error
      ? error.message
      : String(error);

/** The args of the app's one timer mutation (convex/timers.ts). */
export const timerArgs = {
  machine: v.string(),
  id: v.string(),
  event: v.string(),
  // The due time this delivery was scheduled for: it fires only if the timer still has it.
  dueAt: v.number(),
  // Internal: the sub-transaction that runs the step.
  fire: v.optional(v.boolean()),
};
type TimerArgs = ObjectType<typeof timerArgs>;
export type TimerResult =
  | SendResult
  | { status: "stale_timer" }
  | { status: "timer_retrying" | "timer_stuck"; attempt: number; error: string };

// The runtime's view of a machine, for links and timers.
type Runtime = {
  name: string;
  table: string;
  field: string;
  rules: Rules;
  manifest: Manifest;
  receive(ctx: AnyCtx, id: string, event: Event, by: string, depth: number): Promise<SendResult>;
  checkStart(state: unknown): void;
  arm(ctx: AnyCtx, id: string, state: State): Promise<void>;
  deliver(ctx: AnyCtx, args: TimerArgs): Promise<TimerResult>;
};

/**
 * Binds the library to the app's schema, once (convex/machines.ts). `store`
 * is the machineStore component (history, receipts, timers); `timers` is the
 * path of the app's timer mutation, e.g. "timers:fire".
 */
export function machinesFor<Schema extends AnySchema>(
  schema: Schema,
  options: { store?: ComponentApi; timers?: string } = {},
) {
  type DM = DataModelFromSchemaDefinition<Schema>;
  const owned = stateFields(schema);
  const registry = new Map<string, Runtime>();
  const store = options.store;
  const timerRef = options.timers ? makeFunctionReference<"mutation", TimerArgs>(options.timers) : undefined;

  function defineMachine<const C extends Rules>(
    rules: C & NoInfer<Validate<DM, C>>,
    implementation: NoInfer<Implementation<DM, C>>,
  ): Machine<DM, C> {
    const { name, table } = rules;
    const field = rules.field ?? "state";
    const members = stateUnion((schema.tables as Record<string, { validator: AnyValidator } | undefined>)[table]?.validator.fields?.[field]);
    if (!members)
      throw new Error(`defineMachine("${name}"): ${table}.${field} must be a required v.union of v.objects tagged with \`kind: v.literal(...)\`.`);
    const manifest = buildManifest(rules, field, members);
    check(rules, field, members, manifest, implementation as LooseCode);
    if (registry.has(name)) throw new Error(`defineMachine("${name}"): a machine with this name already exists.`);
    if (manifest.states.some((state) => state.timers.length) && (!timerRef || !store))
      throw new Error(`defineMachine("${name}"): it has timers, so pass \`store\` and \`timers\` to machinesFor.`);
    const code = implementation as LooseCode;
    const history = code.history;
    if (history && !store) throw new Error(`defineMachine("${name}"): history needs \`store\` in machinesFor.`);

    const initial = list(rules.initial);
    const callers = new Map(manifest.events.map((event) => [event.type, event.from]));
    const label = (kind: string) => rules.states[kind]?.label ?? kind;
    const timersOf = (kind: string) => rules.states[kind]?.timers ?? {};

    // The state's own transitions for the event, or else its groups', in order.
    function candidates(kind: string, type: string): Transition[] {
      const own = rules.states[kind]?.on?.[type];
      if (own) return list(own);
      for (const group of Object.values(rules.groups ?? {}))
        if (group.states.includes(kind) && group.on?.[type]) return list(group.on[type]);
      return [];
    }
    const eventLabel = (type: string) =>
      manifest.transitions.find((item) => item.event === type && item.label)?.label ?? type;
    // "Edit it" isn't possible while Building. It's possible from Ready.
    function notAccepted(kind: string, type: string) {
      if (manifest.states.find((state) => state.kind === kind)?.final)
        return `${label(kind)} is final. Nothing more can happen.`;
      const from = manifest.states.filter((state) => candidates(state.kind, type).length).map((state) => state.label);
      return from.length
        ? `"${eventLabel(type)}" isn't possible while ${label(kind)}. It's possible from ${from.join(", ")}.`
        : `"${eventLabel(type)}" isn't possible in this machine.`;
    }

    type Decision =
      | { ok: true; transition: Transition }
      | { ok: false; code: "not_accepted" | "guard_blocked"; reasons: string[] };
    /** No writes. Guards run in order and stop at the first that fails, so the reads are only what the path needed. */
    async function decide(ctx: { db: unknown; auth: unknown }, id: string, row: Loose, event: Event): Promise<Decision> {
      const state = row[field] as State;
      if (!rules.states[state.kind]) fail("UNKNOWN_STATE", `${name} has no state "${state.kind}". Was it removed while rows were in it?`);
      const options = candidates(state.kind, event.type);
      if (!options.length) return { ok: false, code: "not_accepted", reasons: [notAccepted(state.kind, event.type)] };
      const reader = readOnly(ctx, raw(ctx));
      const reasons: string[] = [];
      for (const transition of options) {
        let blocked: string | undefined;
        for (const guard of list(transition.guard))
          if (!(await code.guards![guard](reader, { id, row, state, event }))) {
            blocked = guard;
            break;
          }
        if (blocked === undefined) return { ok: true, transition };
        reasons.push(rules.guards![blocked]);
      }
      return { ok: false, code: "guard_blocked", reasons: [...new Set(reasons)] };
    }

    // Leaving a state cancels its timers and entering one arms them. Staying
    // put keeps them, except an `at` timer whose field changed: it moves.
    async function syncTimers(ctx: AnyCtx, id: string, before: State | null, after: State, moved: boolean) {
      const remove = moved && before ? Object.keys(timersOf(before.kind)) : [];
      const arm = Object.entries(timersOf(after.kind)).filter(
        ([, timer]) => moved || ("at" in timer && before?.[timer.at] !== after[timer.at]),
      );
      if (!remove.length && !arm.length) return;
      const add = [];
      for (const [event, timer] of arm) {
        const dueAt = "at" in timer ? (after[timer.at] as number) : Date.now() + timer.after;
        const job = await ctx.scheduler.runAt(dueAt, timerRef!, { machine: name, id, event, dueAt });
        add.push({ event, dueAt, job, attempt: 0 });
      }
      const removed = await ctx.runMutation(store!.timers.sync, { machine: name, subject: id, remove, add });
      for (const timer of removed) if (timer.job) await cancelIfPending(ctx, timer.job);
    }

    async function apply(
      ctx: AnyCtx,
      id: string,
      event: Event,
      options: SendOptions<unknown> & { by?: string; depth: number },
    ): Promise<SendResult> {
      const db = raw(ctx);
      const row = (await db.get(id as GenericId<string>)) as Loose | null;
      if (!row) fail("NOT_FOUND", `No ${table} row ${id}.`);
      const state = row[field] as State;
      const payloadHash = hash(canonical(event));

      // Receipts: the component's query runs in this transaction, so a retry
      // racing the first send conflicts with it, runs again and finds it.
      if (options.requestId) {
        if (!history) fail("NO_HISTORY", `${name} keeps no history, so it can't remember request ${options.requestId}.`);
        const receipt = await ctx.runQuery(store!.history.receipt, { machine: name, subject: id, requestId: options.requestId });
        if (receipt) {
          if (receipt.payloadHash !== payloadHash)
            fail("REQUEST_ID_REUSED", `Request ${options.requestId} was already used for another event.`);
          return { status: "duplicate", from: receipt.from, to: receipt.to };
        }
      }
      if (options.expectedState !== undefined && canonical(options.expectedState) !== canonical(state))
        return { status: "stale" };

      const decision = await decide(ctx, id, row, event);
      if (!decision.ok) {
        // A link this machine refused: the sender's step stands, and it's on record here.
        if (options.by?.includes(":") && history)
          await ctx.runMutation(store!.history.record, {
            machine: name, subject: id, event: event.type, from: state.kind, to: state.kind,
            by: options.by, refused: decision.reasons.join(" "), keep: history.keep,
          });
        return { status: "rejected", code: decision.code, reasons: decision.reasons };
      }
      const transition = decision.transition;
      const to = transition.to ?? state.kind;

      // The effect runs inside this step's record, so what it creates and
      // sends is checked against the transition and collected.
      const step: ActiveStep = {
        machine: name,
        event: event.type,
        sends: list(transition.sends),
        creates: list(transition.creates),
        queued: [],
        created: [],
      };
      const send = (target: { name: string }, ids: string | readonly string[], linked: Event) => {
        const runtime = registry.get(target.name);
        if (!runtime) fail("UNKNOWN_MACHINE", `${name} sends to "${target.name}", which isn't defined.`);
        if (!step.sends.includes(`${target.name}.${linked.type}`))
          fail("UNDECLARED_SEND", `${name}'s ${event.type} step sent ${target.name}.${linked.type}, which its transition doesn't declare in \`sends\`.`);
        if (!runtime.rules.events[name]?.[linked.type])
          fail("UNDECLARED_SEND", `${target.name} doesn't receive ${linked.type} from ${name}.`);
        step.queued.push({ target: runtime, ids: list(ids), event: linked });
      };
      let data: Loose | void = undefined;
      stepsOf(db).push(step);
      try {
        if (transition.effect)
          data = await code.effects![transition.effect]({ ...ctx, db: guardDb(db, owned) }, { id, row, state, event, to, send });
      } finally {
        stepsOf(db).pop();
      }

      // The library owns `kind`, so an effect that spreads the old state is fine.
      const { kind: _kind, ...fresh } = (data ?? {}) as Loose;
      void _kind;
      const next: State =
        transition.to === undefined ? { ...state, ...fresh, kind: state.kind } : { kind: to, ...fresh };
      await db.patch(id as GenericId<string>, { [field]: dropUndefined(next) } as never);
      await syncTimers(ctx, id, state, next, transition.to !== undefined);
      if (history)
        await ctx.runMutation(store!.history.record, {
          machine: name, subject: id, event: event.type, from: state.kind, to,
          requestId: options.requestId, payloadHash,
          payload: options.by ? undefined : history.payload?.(event),
          by: options.by, keep: history.keep,
        });

      // The links, now this row is saved, so the receivers see its new state.
      // A refusal is returned (and recorded by the receiver), and this step
      // stands. Anything that throws still rolls back the whole transaction.
      const sent: Link[] = [];
      for (const { target, ids, event: linked } of step.queued)
        for (const targetId of ids) {
          const result = await target.receive(ctx, targetId, linked, `${name}:${id}`, options.depth + 1);
          sent.push(
            result.status === "done"
              ? { machine: target.name, id: targetId, event: linked.type, status: "done", to: result.to }
              : { machine: target.name, id: targetId, event: linked.type, status: "rejected", reasons: "reasons" in result ? result.reasons : [] },
            ...(result.status === "done" ? result.sent : []),
          );
        }
      return { status: "done", from: state.kind, to, created: step.created, sent };
    }

    const runtime: Runtime = {
      name,
      table,
      field,
      rules,
      manifest,
      async receive(ctx, id, event, by, depth) {
        if (depth > MAX_LINK_DEPTH) fail("LINK_DEPTH", `Links went ${MAX_LINK_DEPTH} deep at ${name} ${id}: is a pair of machines telling each other forever?`);
        return await apply(ctx, id, event, { by, depth });
      },
      checkStart(state) {
        const kind = (state as State | undefined)?.kind;
        if (!initial.includes(kind as string))
          fail("NOT_A_START", `A ${name} can't start in "${kind}". It starts in ${initial.join(" or ")}.`);
      },
      arm: (ctx, id, state) => syncTimers(ctx, id, null, state, true),
      // Delivery runs the step in a sub-transaction (this mutation again,
      // with `fire`). If it throws, its writes roll back, and this mutation
      // still commits a retry with backoff, so a timeout whose refund throws
      // is retried, not lost (LBI #754). After 5 attempts the timer is stuck.
      async deliver(ctx, args) {
        const timers = await ctx.runQuery(store!.timers.list, { machine: name, subject: args.id });
        const timer = timers.find((item) => item.event === args.event);
        if (!timer?.job || timer.dueAt !== args.dueAt) return { status: "stale_timer" };
        if (args.fire) {
          await ctx.runMutation(store!.timers.sync, { machine: name, subject: args.id, remove: [args.event], add: [] });
          if (!(await raw(ctx).get(args.id as GenericId<string>))) return { status: "stale_timer" };
          return await apply(ctx, args.id, { type: args.event }, { by: "timer", depth: 0 });
        }
        try {
          return (await ctx.runMutation(timerRef!, { ...args, fire: true })) as TimerResult;
        } catch (error) {
          const attempt = timer.attempt + 1;
          const message = messageOf(error);
          const retry = attempt < TIMER_ATTEMPTS;
          const dueAt = retry ? Date.now() + TIMER_BACKOFF_MS * 2 ** (attempt - 1) : timer.dueAt;
          const job = retry ? await ctx.scheduler.runAt(dueAt, timerRef!, { machine: name, id: args.id, event: args.event, dueAt }) : undefined;
          await ctx.runMutation(store!.timers.sync, {
            machine: name, subject: args.id, remove: [args.event],
            add: [dropUndefined({ event: args.event, dueAt, job, attempt, error: message }) as { event: string; dueAt: number; attempt: number }],
          });
          return { status: retry ? "timer_retrying" : "timer_stuck", attempt, error: message };
        }
      },
    };
    registry.set(name, runtime);

    const validator = (callers: string[]) =>
      v.union(
        ...manifest.events
          .filter((event) => callers.includes(event.from))
          .map(({ type, from }) => v.object({ type: v.literal(type), ...rules.events[from][type] })),
      );

    const machine = {
      name,
      table,
      field,
      manifest,
      implementation,
      publicEvents: validator(["public"]),
      serverEvents: validator(["public", "server"]),

      async create(ctx: AnyCtx, doc: Loose) {
        const db = raw(ctx);
        const step = stepsOf(db).at(-1);
        if (step && !step.creates.includes(name))
          fail("UNDECLARED_CREATE", `${step.machine}'s ${step.event} step created a ${name}, but its transition doesn't declare \`creates: "${name}"\`.`);
        // Every machine on the row starts here, so each must be loaded.
        const machines = (owned.get(table) ?? []).map(
          (stateField) =>
            [...registry.values()].find((other) => other.table === table && other.field === stateField) ??
            fail("UNKNOWN_MACHINE", `${table}.${stateField} has no machine loaded. Import its module where ${name}.create runs.`),
        );
        for (const other of machines) other.checkStart(doc[other.field]);
        const id = (await db.insert(table as never, doc as never)) as string;
        for (const other of machines) await other.arm(ctx, id, doc[other.field] as State);
        step?.created.push({ machine: name, id });
        return id;
      },

      async send(ctx: AnyCtx, id: string, event: Event, options: SendOptions<unknown> = {}) {
        if (stepsOf(raw(ctx)).length)
          fail("SEND_IN_EFFECT", `${name}.send was called from an effect. Use the effect's own \`send\`, and declare it in \`sends\`.`);
        const from = callers.get(event.type);
        if (from === "server" && !(ctx as unknown as ServerMark)[SERVER])
          fail("SERVER_EVENT", `${event.type} is a server event: send it from an internalMutation (convex/functions.ts), not a public one.`);
        if (from !== "public" && from !== "server")
          fail("INVALID_EVENT", `${name} doesn't take "${event.type}" from callers.`);
        return await apply(ctx, id, event, { ...options, depth: 0 });
      },

      async inspect(ctx: GenericQueryCtx<DM0>, id: string, given: Event[] = []) {
        const row = (await raw(ctx).get(id as GenericId<string>)) as Loose | null;
        if (!row) return null;
        const state = row[field] as State;
        const events: NextStep[] = [];
        for (const { type, from } of manifest.events) {
          if (from !== "public" && from !== "server") continue;
          const first = candidates(state.kind, type)[0];
          const candidate = given.find((item) => item.type === type);
          const needsInput = !candidate && Object.keys(rules.events[from][type]).length > 0 && first;
          const decision = needsInput ? undefined : await decide(ctx, id, row, candidate ?? { type });
          events.push({
            event: type,
            caller: from,
            label: first?.label ?? eventLabel(type),
            to: decision?.ok ? (decision.transition.to ?? null) : (first?.to ?? null),
            allowed: decision ? decision.ok : "needs_input",
            ...(decision && !decision.ok ? { code: decision.code, reasons: decision.reasons } : { reasons: [] }),
          });
        }
        const timers = Object.keys(timersOf(state.kind)).length
          ? (await ctx.runQuery(store!.timers.list, { machine: name, subject: id })).map((timer) => ({
              event: timer.event, dueAt: timer.dueAt, attempt: timer.attempt,
              ...(timer.error ? { error: timer.error } : {}), stuck: !timer.job,
            }))
          : [];
        return { kind: state.kind, label: label(state.kind), events, timers };
      },

      async remove(ctx: AnyCtx, id: string) {
        if (store) {
          const timers = await ctx.runMutation(store.timers.sync, { machine: name, subject: id, remove: "all", add: [] });
          for (const timer of timers) if (timer.job) await cancelIfPending(ctx, timer.job);
          await ctx.runMutation(store.history.forget, { machine: name, subject: id });
        }
        await raw(ctx).delete(id as GenericId<string>);
      },
      "~types": undefined as never,
    };
    return machine as unknown as Machine<DM, C>;
  }

  return {
    defineMachine,
    /** For the app's public `mutation`: a db that can't write a machine's state. */
    publicCtx: (ctx: { db: unknown }) => ({ db: guardDb(raw(ctx), owned) as unknown as GuardedDb<DM> }),
    /** For the app's `internalMutation`: the same db, and the mark that lets it send server events. */
    serverCtx: (ctx: { db: unknown }) => ({
      db: guardDb(raw(ctx), owned) as unknown as GuardedDb<DM>,
      [SERVER]: true as const,
    }),
    /** The handler of the app's timer mutation: `internalMutation({ args: timerArgs, handler: timer })`. */
    async timer(ctx: GenericMutationCtx<DM>, args: TimerArgs): Promise<TimerResult> {
      const machine = registry.get(args.machine);
      if (!machine) fail("UNKNOWN_MACHINE", `No machine "${args.machine}" for this timer. Import its module in the timer mutation's.`);
      return await machine.deliver(ctx as unknown as AnyCtx, args);
    },
  };
}

type LooseCode = {
  guards?: Record<string, (ctx: GenericQueryCtx<DM0>, args: unknown) => boolean | Promise<boolean>>;
  effects?: Record<string, (ctx: unknown, args: unknown) => Promise<Loose | void>>;
  history?: { keep?: number; payload?: (event: Event) => Record<string, Value> | undefined };
};

// --------------------------------------------------- Checks and manifest

function transitionsOf(on: OnRules | undefined) {
  return Object.entries(on ?? {}).flatMap(([event, entry]) => list<Transition>(entry).map((item) => ({ event, item })));
}

function buildManifest(rules: Rules, field: string, members: Map<string, AnyValidator>): Manifest {
  const groups = Object.entries(rules.groups ?? {});
  const transition = (from: string, group: boolean, event: string, item: Transition): Manifest["transitions"][number] =>
    dropUndefined({
      from, group, event,
      to: item.to ?? null,
      guards: list(item.guard),
      effect: item.effect,
      sends: list(item.sends),
      creates: list(item.creates),
      label: item.label,
    }) as Manifest["transitions"][number];
  return {
    name: rules.name,
    table: rules.table,
    field,
    initial: list(rules.initial),
    states: [...members].map(([kind, member]) => {
      const timers = Object.entries(rules.states[kind]?.timers ?? {}).map(([event, timer]) => ({ event, ...timer }));
      const moves = rules.states[kind]?.on || groups.some(([, group]) => group.on && group.states.includes(kind));
      return {
        kind,
        label: rules.states[kind]?.label ?? kind,
        data: Object.keys(member.fields!).filter((key) => key !== "kind"),
        final: !moves && !timers.length,
        timers,
      };
    }),
    groups: groups.map(([name, group]) => ({ name, label: group.label ?? name, states: [...group.states] })),
    events: Object.entries(rules.events).flatMap(([from, events]) => Object.keys(events).map((type) => ({ type, from }))),
    guards: { ...rules.guards },
    transitions: [
      ...groups.flatMap(([name, group]) => transitionsOf(group.on).map(({ event, item }) => transition(name, true, event, item))),
      ...[...members.keys()].flatMap((kind) =>
        transitionsOf(rules.states[kind]?.on).map(({ event, item }) => transition(kind, false, event, item)),
      ),
    ],
  };
}

/** Throws on the mistakes the types can't see, or that plain JS makes. */
function check(rules: Rules, field: string, members: Map<string, AnyValidator>, manifest: Manifest, code: LooseCode) {
  const problems: string[] = [];
  const kinds = new Set(members.keys());
  const events = new Map<string, string>();
  if (field !== "state" && !field.endsWith("State")) problems.push(`The field "${field}" should be \`state\`, or \`<name>State\`.`);
  for (const [from, declared] of Object.entries(rules.events))
    for (const type of Object.keys(declared)) {
      if (events.has(type)) problems.push(`Event ${type} is declared twice, for ${events.get(type)} and ${from}.`);
      events.set(type, from);
    }
  for (const kind of kinds) if (!rules.states[kind]) problems.push(`State "${kind}" (from the schema) has no rules.`);
  for (const kind of Object.keys(rules.states)) if (!kinds.has(kind)) problems.push(`"${kind}" isn't a state in the schema's union.`);
  for (const kind of list(rules.initial)) if (!kinds.has(kind)) problems.push(`initial "${kind}" isn't a state.`);
  for (const [name, group] of Object.entries(rules.groups ?? {}))
    for (const kind of group.states) if (!kinds.has(kind)) problems.push(`Group "${name}" has unknown state "${kind}".`);
  for (const [kind, rule] of Object.entries(rules.states))
    for (const [timer, spec] of Object.entries(rule.timers ?? {})) {
      if (events.has(timer)) problems.push(`"${kind}"'s timer ${timer} has the name of an event.`);
      if ("at" in spec && members.get(kind)?.fields?.[spec.at]?.kind !== "float64")
        problems.push(`"${kind}"'s timer ${timer} is at "${spec.at}", which isn't a number field of its data.`);
      if (!manifest.transitions.some((item) => item.event === timer && (item.from === kind || rules.groups?.[item.from]?.states.includes(kind))))
        problems.push(`"${kind}"'s timer ${timer} has no transition.`);
    }
  for (const item of manifest.transitions) {
    const where = `${item.group ? "group " : ""}"${item.from}" on ${item.event}`;
    const timers = item.group
      ? rules.groups![item.from].states.flatMap((kind) => Object.keys(rules.states[kind]?.timers ?? {}))
      : Object.keys(rules.states[item.from]?.timers ?? {});
    if (!events.has(item.event) && !timers.includes(item.event)) problems.push(`${where}: no such event, or timer of this state.`);
    if (item.to !== null && !kinds.has(item.to)) problems.push(`${where} goes to unknown state "${item.to}".`);
    if (item.to !== null && !item.effect && Object.keys(members.get(item.to)?.fields ?? {}).length > 1)
      problems.push(`${where} enters "${item.to}", which has data, so it needs an effect that returns it.`);
    for (const guard of item.guards) if (!rules.guards?.[guard]) problems.push(`${where} uses undeclared guard "${guard}".`);
    if (item.effect && !code.effects?.[item.effect]) problems.push(`Effect "${item.effect}" has no code.`);
    for (const send of item.sends) if (!/^[^.]+\.[^.]+$/.test(send)) problems.push(`${where} sends "${send}", which isn't "machine.EVENT".`);
  }
  for (const guard of Object.keys(rules.guards ?? {})) if (!code.guards?.[guard]) problems.push(`Guard "${guard}" has no code.`);
  for (const type of events.keys())
    if (!manifest.transitions.some((item) => item.event === type)) problems.push(`Event ${type} isn't handled by any state.`);
  if (problems.length) throw new Error(`defineMachine("${rules.name}"):\n- ${problems.join("\n- ")}`);
}

/**
 * The links across machines, checked: each `sends` names a machine that
 * receives that event from the sender, each received event is sent by
 * someone and handled somewhere, and each `creates` names a machine. The
 * types can't see across machines' rules, so the diagram script and a test
 * run this.
 */
export function checkLinks(machines: Manifest[]): string[] {
  const problems: string[] = [];
  const byName = new Map(machines.map((machine) => [machine.name, machine]));
  for (const machine of machines) {
    for (const item of machine.transitions) {
      const where = `${machine.name} ${item.from} on ${item.event}`;
      for (const created of item.creates)
        if (!byName.has(created)) problems.push(`${where} creates "${created}", which isn't defined.`);
      for (const send of item.sends) {
        const [target, event] = send.split(".");
        if (!byName.has(target)) problems.push(`${where} sends to "${target}", which isn't defined.`);
        else if (!byName.get(target)!.events.some((item) => item.type === event && item.from === machine.name))
          problems.push(`${where} sends ${event} to ${target}, which doesn't receive it from ${machine.name}.`);
      }
    }
    for (const { type, from } of machine.events) {
      if (from === "public" || from === "server") continue;
      const sender = byName.get(from);
      if (!sender) problems.push(`${machine.name} receives ${type} from "${from}", which isn't defined.`);
      else if (!sender.transitions.some((item) => item.sends.includes(`${machine.name}.${type}`)))
        problems.push(`${machine.name} receives ${type} from ${from}, which never sends it.`);
    }
  }
  return problems;
}
