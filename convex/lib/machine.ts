// Convex-native state machines, v4.
//
// A machine's states are a union in the app's schema, tagged with `kind`, on
// a field named `state` (or `<name>State` when a row holds several). Nothing
// else about the machine is on the row: its timers and history are two
// library tables the app spreads into its schema (`machineTables`). The rules
// are data: who sends each event, what each state does with it, its timers,
// the links it sends. The code behind them is the second argument. All of it
// runs in the caller's own transaction:
//
//   create(ctx, fields, event)   a row is born by an event: a start transition picks its first state
//   send(ctx, id, event)         a caller's event, after its role's check
//   sendServer(ctx, id, event)   internal code: no role check, and the only way to send `server` events
//   inspect(ctx, id)             what this caller may do now, and why not, without writing
//   remove(ctx, id)              delete the row, cancel its timers, and record it
//
// `decide` is the one code path send and inspect share, so a button the page
// offers is the step the server takes (LBI #635).
import { defineTable, makeFunctionReference, type Auth, type DataModelFromSchemaDefinition, type DocumentByName } from "convex/server";
import type { GenericDataModel, GenericDatabaseReader, GenericDatabaseWriter, GenericMutationCtx, GenericQueryCtx } from "convex/server";
import type { SchemaDefinition, TableNamesInDataModel, WithoutSystemFields } from "convex/server";
import { compareValues, ConvexError, v, type GenericId, type ObjectType, type PropertyValidators, type Validator, type Value } from "convex/values";
import { validate, ValidationError } from "convex-helpers/validators";

// ------------------------------------------------------------- The tables

/** The library's two tables: `defineSchema({ ...machineTables, ...appTables })`. Only the library writes them. */
export const machineTables = {
  // A row's pending timers. `job` is the scheduled delivery: if it threw,
  // `db.system.get(job)` says "failed", and the timer stays until rearmed.
  machineTimers: defineTable({ machine: v.string(), subject: v.string(), event: v.string(), dueAt: v.number(), job: v.id("_scheduled_functions") }).index(
    "by_subject",
    ["machine", "subject", "event"],
  ),
  // One row per step, in order of _creationTime.
  machineHistory: defineTable({
    machine: v.string(),
    subject: v.string(),
    event: v.string(),
    from: v.string(),
    to: v.string(),
    // A role, "server", "timer", "app" (remove), or "<machine>:<id>" for a link.
    by: v.string(),
    // A timer's event the state refused: nothing happened, and why.
    refused: v.optional(v.string()),
    // Links this step sent that were refused, and let stand by `onRefused: "ignore"`.
    ignored: v.optional(v.array(v.string())),
  }).index("by_subject", ["machine", "subject"]),
};
type LibraryTable = keyof typeof machineTables;
const LIBRARY = Object.keys(machineTables);

/** No role, machine, state, event or timer may have one of these names. */
export const RESERVED = ["start", "server", "timer", "app", "remove", "removed"];

// ------------------------------------------------------------------ Rules

export type Transition = {
  to?: string; // the state it goes to; leave it out to stay put
  guard?: string | readonly string[]; // named guards, checked in order: all must pass
  effect?: string; // does the step's work, and returns the whole next state
  sends?: readonly LinkRule[]; // links the library sends once the step is saved (their code is in `links`)
  creates?: string | readonly string[]; // machines whose rows its effect creates, with the effect's `create`
  label?: string;
};
/** If the receiver refuses: "rollback" (the default) throws LINK_REFUSED; "ignore" records it in the sender's history. */
export type LinkRule = { machine: string; event: string; onRefused?: "rollback" | "ignore" };
type OnRules = Record<string, Transition | readonly Transition[]>;
/** Sends the state its event a fixed time after it's entered, or at a time in its data. */
export type TimerRule = { after: number } | { at: string };
export type Rules = {
  name: string;
  table: string;
  field?: string; // `state` (the default), or `<name>State` when a row holds several machines
  callers?: Record<string, string>; // the roles callers send events as, each with the sentence a refused caller gets
  events: Record<string, Record<string, PropertyValidators>>; // by who sends them: a role, `server`, or another machine
  guards?: Record<string, string>; // each guard's "why not"
  states: Record<string, { label?: string; timers?: Record<string, TimerRule>; on?: OnRules }>; // `start`, and every state
};

// ----------------------------------------------- Types read off the schema

type DM0 = GenericDataModel;
type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;
type Item<T> = T extends readonly (infer U)[] ? U : T;
type NameOf<C> = C extends { name: infer N extends string } ? N : string;
type TableOf<C> = C extends { table: infer T extends string } ? T : never;
type FieldOf<C> = C extends { field: infer F extends string } ? F : "state";
type DocOf<DM extends DM0, C> = TableOf<C> extends TableNamesInDataModel<DM> ? DocumentByName<DM, TableOf<C>> : never;
/** The machine's union: the value of its state field. */
export type StateOf<DM extends DM0, C> = DocOf<DM, C>[FieldOf<C> & keyof DocOf<DM, C>];
export type KindOf<DM extends DM0, C> = StateOf<DM, C> extends infer U ? (U extends { kind: infer K extends string } ? K : never) : never;
type Member<DM extends DM0, C, K> = Extract<StateOf<DM, C>, { kind: K }>;
type HasData<DM extends DM0, C, K> = [Exclude<keyof Member<DM, C, K>, "kind">] extends [never] ? false : true;
/** A table's state fields: `state` or `<name>State`, holding a union tagged with `kind`. */
type StateFieldsOf<DM extends DM0, T> = T extends TableNamesInDataModel<DM>
  ? {
      [F in keyof DocumentByName<DM, T>]: F extends "state" | `${string}State`
        ? DocumentByName<DM, T>[F] extends { kind: string }
          ? F
          : never
        : never;
    }[keyof DocumentByName<DM, T>] &
      string
  : never;
/** A new row's own fields, what `create` takes: its machines pick their states. */
type FieldsOf<DM extends DM0, C> = Expand<Omit<WithoutSystemFields<DocOf<DM, C>>, StateFieldsOf<DM, TableOf<C>>>>;

type EventsOf<C> = C extends { events: infer E } ? E : {};
type StatesOf<C> = C extends { states: infer S } ? S : {};
type OnOf<R> = R extends { on: infer O } ? O : {};
type TimersOf<R> = R extends { timers: infer T } ? T : {};
type RoleNames<C> = keyof (C extends { callers: infer R } ? R : {}) & string;
type GuardNames<C> = keyof (C extends { guards: infer G } ? G : {}) & string;
type EventUnion<P> = {
  [K in keyof P & string]: Expand<{ type: K } & (P[K] extends PropertyValidators ? ObjectType<P[K]> : {})>;
}[keyof P & string];
/** The events a group sends: a role, "server", or a machine's name. */
export type EventFrom<C, G> = G extends keyof EventsOf<C> ? EventUnion<EventsOf<C>[G]> : never;
/** What `send` takes: its roles' events. */
export type RoleEvent<C> = EventFrom<C, RoleNames<C>>;
/** What `sendServer` takes: its roles' events and its `server` events. */
export type ServerEvent<C> = RoleEvent<C> | EventFrom<C, "server">;
type EventNames<C> = { [K in keyof EventsOf<C>]: keyof EventsOf<C>[K] & string }[keyof EventsOf<C>];
type TimerNames<C> = { [S in keyof StatesOf<C>]: keyof TimersOf<StatesOf<C>[S]> & string }[keyof StatesOf<C>];
type AnyEvent<C> =
  | { [K in keyof EventsOf<C>]: EventUnion<EventsOf<C>[K]> }[keyof EventsOf<C>]
  | (TimerNames<C> extends infer N ? (N extends string ? { type: N } : never) : never);
type StartOf<C> = StatesOf<C> extends { start: infer S } ? S : {};
type StartEvents<C> = keyof OnOf<StartOf<C>> & string;
type GroupOf<C, E> = { [G in keyof EventsOf<C>]: E extends keyof EventsOf<C>[G] ? G : never }[keyof EventsOf<C>];
/** Who sent a link's event: `{ machine, id }`. Callers', the server's and timers' events have none. */
type LinkFrom<C, E> = E extends unknown
  ? GroupOf<C, E> extends infer G
    ? [G] extends [never]
      ? undefined
      : G extends RoleNames<C> | "server"
        ? undefined
        : { machine: G; id: string }
    : never
  : never;

// Where a guard, an effect or a link is named, so its code gets the state
// narrowed to the states it runs in, the event to the events it runs on, and
// (for an effect) the state it enters as its return type.
type Stay = "(stays)";
type LinkName<L> = L extends { machine: infer M extends string; event: infer E extends string } ? `${M}.${E}` : never;
type NameIn<Key extends string, V> = Key extends "sends" ? LinkName<Item<V>> : Item<V>;
type UsesIn<O, From, Key extends string, N> = {
  [E in keyof O]: Item<O[E]> extends infer T
    ? T extends Record<Key, infer V>
      ? N extends NameIn<Key, V>
        ? { from: From; event: E; to: T extends { to: infer To } ? To : Stay; creates: T extends { creates: infer Cr } ? Item<Cr> : never }
        : never
      : never
    : never;
}[keyof O];
type Uses<C, Key extends string, N> = { [S in keyof StatesOf<C>]: UsesIn<OnOf<StatesOf<C>[S]>, S, Key, N> }[keyof StatesOf<C>];
type NamesOf<C, Key extends string> = {
  [S in keyof StatesOf<C>]: {
    [E in keyof OnOf<StatesOf<C>[S]>]: Item<OnOf<StatesOf<C>[S]>[E]> extends infer T ? (T extends Record<Key, infer V> ? NameIn<Key, V> : never) : never;
  }[keyof OnOf<StatesOf<C>[S]>];
}[keyof StatesOf<C>] &
  string;

type FromOf<U> = U extends { from: infer F } ? F : never;
type EventOf<U> = U extends { event: infer E } ? E : never;
type ToOf<U> = U extends { from: infer F; to: infer T } ? (T extends Stay ? F : T) : never;
type IdArg<C, F> = F extends "start" ? undefined : GenericId<TableOf<C>>;
type RowArg<DM extends DM0, C, F> = F extends "start" ? FieldsOf<DM, C> : DocOf<DM, C>;
type StateArg<DM extends DM0, C, F> = F extends "start" ? undefined : Member<DM, C, F>;
type StepArgs<DM extends DM0, C, U> = {
  /** A start transition runs before its row exists, so it has no ID. */
  id: IdArg<C, FromOf<U>>;
  /** The row, or for a start transition the fields it's created with. */
  row: RowArg<DM, C, FromOf<U>>;
  /** Narrowed to the states this runs in: `state.building` while building. */
  state: StateArg<DM, C, FromOf<U>>;
  /** Narrowed to the events this runs on. */
  event: Extract<AnyEvent<C>, { type: EventOf<U> }>;
  /** The machine and row that sent it, for a link's event. */
  from: LinkFrom<C, EventOf<U>>;
};

type AnyMachine = { readonly name: string; readonly "~types": { rules: unknown; table: string; fields: unknown } };
type RulesOf<M> = M extends { "~types": { rules: infer R } } ? R : never;
/** An effect's `create`: a row of a machine its transition `creates`, born by an event it takes from this machine. */
export type CreateFn<C, U> = <M extends AnyMachine & { name: U extends { creates: infer Cr } ? Cr : never }>(
  machine: M,
  fields: M["~types"]["fields"],
  event: Extract<EventFrom<RulesOf<M>, NameOf<C>>, { type: StartEvents<RulesOf<M>> }>,
) => Promise<GenericId<M["~types"]["table"]>>;

/** What guards and callers get: reads, and who's asking. */
export type GuardCtx<DM extends DM0> = { db: GenericDatabaseReader<DM>; auth: Auth };
export type CallerFn<DM extends DM0, C> = (ctx: GuardCtx<DM>, row: FieldsOf<DM, C>) => boolean | Promise<boolean>;
export type GuardFn<DM extends DM0, C, N> = (ctx: GuardCtx<DM>, args: StepArgs<DM, C, Uses<C, "guard", N>>) => boolean | Promise<boolean>;
export type EffectFn<DM extends DM0, C, N> = (
  ctx: AppCtx<DM>,
  args: StepArgs<DM, C, Uses<C, "effect", N>> & { to: ToOf<Uses<C, "effect", N>>; create: CreateFn<C, Uses<C, "effect", N>> },
) => Promise<Member<DM, C, ToOf<Uses<C, "effect", N>>>>;
/** Run once the step is saved: `row` is the row now, `state` the state it left and `next` the one it entered. */
type LinkArgs<DM extends DM0, C, U> = {
  db: GenericDatabaseReader<DM>;
  id: GenericId<TableOf<C>>;
  row: DocOf<DM, C>;
  state: StateArg<DM, C, FromOf<U>>;
  next: Member<DM, C, ToOf<U>>;
  event: Extract<AnyEvent<C>, { type: EventOf<U> }>;
};
type Targets = string | readonly string[];
export type LinkCode<DM extends DM0, C, N> = {
  /** The row to tell, or a list of rows (a fan-out, found by a query). */
  to: (args: LinkArgs<DM, C, Uses<C, "sends", N>>) => Targets | Promise<Targets>;
  /** The event's payload, checked against the receiver's validator. */
  payload?: (args: LinkArgs<DM, C, Uses<C, "sends", N>>) => Record<string, Value>;
};
type Needs<Names, T> = [Names] extends [never] ? { [K in keyof T]?: {} } : T;
export type Implementation<DM extends DM0, C> = Needs<RoleNames<C>, { callers: { [R in RoleNames<C>]: CallerFn<DM, C> } }> &
  Needs<GuardNames<C>, { guards: { [N in GuardNames<C>]: GuardFn<DM, C, N> } }> &
  Needs<NamesOf<C, "effect">, { effects: { [N in NamesOf<C, "effect">]: EffectFn<DM, C, N> } }> &
  Needs<NamesOf<C, "sends">, { links: { [N in NamesOf<C, "sends">]: LinkCode<DM, C, N> } }>;

// --------------------------------------------- Checking the rules' types

// `defineMachine` infers the rules as one literal type, C, then checks C
// against this mirror of itself. Where something's wrong the mirror holds a
// sentence, so the error lands on that property and reads as a reason.
type Fine<Problem> = [Problem] extends [never] ? unknown : Problem;
type First<Ps extends unknown[]> = Ps extends [infer H, ...infer R] ? ([H] extends [never] ? First<R> : H) : never;
type Each<X, Message extends string> = X extends string ? `${X}${Message}` : never;
// A string option's reason is an object: two string literals intersect to never.
type Is<X, Allowed, Problem extends string> = [X] extends [Allowed] ? unknown : { problem: Problem };
type TransitionCheck<DM extends DM0, C, T, Start> = Fine<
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
        : Start extends true
          ? "a start transition needs `to`: the state the row starts in"
          : never,
      T extends { guard: infer G } ? Each<Exclude<Item<G>, GuardNames<C>>, " isn't declared in guards"> : never,
      Start extends true ? (T extends { creates: unknown } ? "a start transition can't create: its row doesn't exist yet" : never) : never,
    ]
  >
>;
// A list maps through a type parameter, so a tuple stays a tuple.
type ListCheck<DM extends DM0, C, L extends readonly unknown[], Start> = { [I in keyof L]: TransitionCheck<DM, C, L[I], Start> };
type OnCheck<DM extends DM0, C, O, Timers extends string, Start> = {
  [E in keyof O]: E extends EventNames<C> | Timers
    ? O[E] extends infer L extends readonly unknown[]
      ? ListCheck<DM, C, L, Start>
      : TransitionCheck<DM, C, O[E], Start>
    : `${E & string} isn't one of this machine's events, or a timer of this state`;
};
// `{} extends Pick<M, F>` holds for an optional field, so an `at` can't name one.
type RequiredNumbers<M> = { [F in keyof M]-?: {} extends Pick<M, F> ? never : M[F] extends number ? F : never }[keyof M];
type StateCheck<DM extends DM0, C, K, R> = {
  label?: string;
  timers?: {
    [T in keyof TimersOf<R>]: TimersOf<R>[T] extends { at: infer F }
      ? { at: Is<F, RequiredNumbers<Member<DM, C, K>>, "not a required number field of this state's data"> }
      : { after: number };
  };
  on?: OnCheck<DM, C, OnOf<R>, keyof TimersOf<R> & string, false>;
};
export type Validate<DM extends DM0, C> = {
  table: Is<TableOf<C>, TableNamesInDataModel<DM>, "not a table in the schema">;
  field?: Is<FieldOf<C>, StateFieldsOf<DM, TableOf<C>>, "not `state` or `<name>State` holding a union tagged with `kind`">;
  // `start`, every state in the union, and nothing else.
  states: { start: { label?: string; on: OnCheck<DM, C, OnOf<StartOf<C>>, never, true> } } & {
    [K in KindOf<DM, C>]: StateCheck<DM, C, K, K extends keyof StatesOf<C> ? StatesOf<C>[K] : {}>;
  } & { [K in Exclude<keyof StatesOf<C>, KindOf<DM, C> | "start">]: "not a state in the schema's union" };
};

// ------------------------------------------------------ The write guard

type Refused<DM extends DM0, T, Advice extends string> = T extends LibraryTable
  ? `${T} is the machine library's table: only it writes there`
  : [StateFieldsOf<DM, T>] extends [never]
    ? T
    : `${T & string} rows hold a machine's state: ${Advice}`;
/** `ctx.db` for app mutations and effects: writing a machine's state, or deleting its row, is a compile error and a runtime one. */
export type GuardedDb<DM extends DM0> = Omit<GenericDatabaseWriter<DM>, "insert" | "patch" | "replace" | "delete"> & {
  insert<T extends TableNamesInDataModel<DM>>(
    table: Refused<DM, T, "create them with the machine's create()">,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<GenericId<T>>;
  patch<T extends TableNamesInDataModel<DM>>(
    table: T extends LibraryTable ? Refused<DM, T, ""> : T,
    id: GenericId<T>,
    value: Partial<Omit<DocumentByName<DM, T>, "_id" | "_creationTime" | StateFieldsOf<DM, T>>> & {
      [K in StateFieldsOf<DM, T>]?: `${K} belongs to a machine: send it an event`;
    },
  ): Promise<void>;
  replace<T extends TableNamesInDataModel<DM>>(
    table: Refused<DM, T, "patch the app's fields instead">,
    id: GenericId<T>,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<void>;
  delete<T extends TableNamesInDataModel<DM>>(
    table: Refused<DM, T, "remove them with the machine's remove(), or send them to a deleted state">,
    id: GenericId<T>,
  ): Promise<void>;
};
/** The ctx app mutations and effects get. */
export type AppCtx<DM extends DM0> = Omit<GenericMutationCtx<DM>, "db"> & { db: GuardedDb<DM> };

// ---------------------------------------------------------- The machine

type StepCtx<DM extends DM0> = Omit<GenericMutationCtx<DM>, "db"> & { db: object };
type TypeOf<E> = E extends { type: infer T extends string } ? T : never;
type ReadCtx<DM extends DM0> = Omit<GenericQueryCtx<DM>, "db"> & { db: object };
/** `expectedState`: the state the caller last saw. If the row's state differs, nothing runs and the result is `stale`. */
export type SendOptions<S> = { expectedState?: S };
/** A link's delivery, and what the receiver did with it. */
export type Delivery = { machine: string; id: string; event: string; status: "done" | "ignored"; to?: string; reasons?: string[] };
type Done<K> = { status: "done"; from: K | "start"; to: K; created: { machine: string; id: string }[]; sent: Delivery[] };
export type Rejected = { status: "rejected"; code: "not_allowed" | "not_accepted" | "guard_blocked"; reasons: string[] };
export type SendResult<K extends string = string> = Done<K> | Rejected | { status: "stale" };
export type CreateResult<K extends string = string, Id = string> = (Done<K> & { id: Id }) | Rejected;
/** `to` null: stays put. "needs_input": the event has a payload, and none was given to try. */
export type NextStep<E extends string = string, K extends string = string> = {
  event: E;
  label: string;
  to: K | null;
  allowed: true | false | "needs_input";
  code?: "not_accepted" | "guard_blocked";
  reasons: string[];
};
/** The events this caller's roles may send, and pending timers with their job's state ("failed": rearmTimer retries it). */
export type Inspection<E extends string = string, K extends string = string> = {
  kind: K;
  label: string;
  events: NextStep<E, K>[];
  timers: { event: string; dueAt: number; job: string }[];
};

export type Machine<DM extends DM0, C> = {
  readonly name: NameOf<C>;
  readonly table: TableOf<C>;
  readonly field: FieldOf<C>;
  readonly manifest: Manifest;
  /** Each role's events, and the server's, as validators for an endpoint's args. */
  readonly events: { [G in RoleNames<C> | ("server" extends keyof EventsOf<C> ? "server" : never)]: Validator<EventFrom<C, G>, "required", string> };
  /** A row born by a role's start event, after the role's check. */
  create(ctx: StepCtx<DM>, fields: FieldsOf<DM, C>, event: Extract<RoleEvent<C>, { type: StartEvents<C> }>): Promise<CreateResult<KindOf<DM, C>, GenericId<TableOf<C>>>>;
  /** From internal code: no role check, and `server` start events too. */
  createServer(ctx: StepCtx<DM>, fields: FieldsOf<DM, C>, event: Extract<ServerEvent<C>, { type: StartEvents<C> }>): Promise<CreateResult<KindOf<DM, C>, GenericId<TableOf<C>>>>;
  /** A caller's event: its role's check runs first. */
  send(ctx: StepCtx<DM>, id: GenericId<TableOf<C>>, event: RoleEvent<C>, options?: SendOptions<StateOf<DM, C>>): Promise<SendResult<KindOf<DM, C>>>;
  /** For internal code only (a lint rule checks it's in an internalMutation): no role check, and `server` events too. */
  sendServer(ctx: StepCtx<DM>, id: GenericId<TableOf<C>>, event: ServerEvent<C>, options?: SendOptions<StateOf<DM, C>>): Promise<SendResult<KindOf<DM, C>>>;
  /** What this caller's events would do now, and why not. Pass events to try ones with payloads. */
  inspect(ctx: ReadCtx<DM>, id: GenericId<TableOf<C>>, events?: RoleEvent<C>[]): Promise<Inspection<TypeOf<RoleEvent<C>>, KindOf<DM, C>> | null>;
  /** Deletes the row, cancels the timers of every machine on it, and records it in their history. */
  remove(ctx: StepCtx<DM>, id: GenericId<TableOf<C>>): Promise<void>;
  /** The code behind each name. Tests can spy on one here. */
  readonly implementation: Implementation<DM, C>;
  readonly "~types": { rules: C; table: TableOf<C>; fields: FieldsOf<DM, C>; state: StateOf<DM, C>; kind: KindOf<DM, C> };
};

/** Read straight off the rules and the schema's validator, for diagrams and checks. */
export type Manifest = {
  name: string;
  table: string;
  field: string;
  states: { kind: string; label: string; data: string[]; final: boolean; timers: { event: string; after?: number; at?: string }[] }[];
  events: { type: string; from: string }[]; // `from`: a role, "server", or a machine
  roles: Record<string, string>;
  guards: Record<string, string>;
  transitions: {
    from: string; // a state, or "start"
    event: string;
    to: string | null; // null: stays put
    guards: string[];
    effect?: string;
    sends: { machine: string; event: string; onRefused: "rollback" | "ignore" }[];
    creates: string[];
    label?: string;
  }[];
};

export type ErrorCode = "NOT_FOUND" | "INVALID_EVENT" | "UNKNOWN_STATE" | "WRONG_STATE" | "CONCURRENT_SEND" | "UNDECLARED_CREATE"
  | "LINK_REFUSED" | "LINK_DEPTH" | "LINK_BUDGET" | "UNKNOWN_MACHINE" | "STATE_WRITE_OUTSIDE_MACHINE"; // prettier-ignore
export function fail(code: ErrorCode, message: string): never {
  throw new ConvexError({ code, message });
}

// ----------------------------------------------------------------- Runtime

type Loose = Record<string, unknown>;
type State = Loose & { kind: string };
type Event = Loose & { type: string };
type AnyCtx = GenericMutationCtx<DM0>;
type Db = GenericDatabaseWriter<DM0>;
type AnyValidator = Validator<unknown, "required" | "optional", string> & { fields?: Record<string, AnyValidator>; members?: AnyValidator[]; value?: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any schema, as convex/server types it
type AnySchema = SchemaDefinition<any, boolean>;
const MAX_LINK_DEPTH = 8;
const LINK_BUDGET = 100;

const list = <T>(value: T | readonly T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? [...value] : [value as T]);
const same = (a: unknown, b: unknown) => compareValues(a as Value, b as Value) === 0;
const tablesOf = (schema: AnySchema) => schema.tables as Record<string, { validator: AnyValidator }>;

// The library writes through the raw db. A guarded db keeps it here.
const RAW = Symbol.for("convex-machines.rawDb");
const raw = (ctx: { db: unknown }): Db => ((ctx.db as Loose)[RAW as unknown as string] as Db | undefined) ?? (ctx.db as Db);
const reader = (db: Db) =>
  ({ get: db.get.bind(db), query: db.query.bind(db), normalizeId: db.normalizeId.bind(db), system: db.system }) as unknown as GenericDatabaseReader<DM0>;
const guardCtx = (ctx: { db: unknown; auth: unknown }) => ({ db: reader(raw(ctx)), auth: ctx.auth });

// One step at a time per transaction: two sends at once would both read the
// row before either wrote it. Taken before the first await, released when
// the step and its links are done.
const busy = new WeakSet<object>();
async function exclusive<T>(ctx: { db: unknown }, run: () => Promise<T>): Promise<T> {
  const db = raw(ctx);
  if (busy.has(db))
    fail("CONCURRENT_SEND", "A machine step is already running on this ctx. Await each send in turn, and tell other machines from a transition's `sends`.");
  busy.add(db);
  try {
    return await run();
  } finally {
    busy.delete(db);
  }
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
export function stateFields(schema: AnySchema): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [table, { validator }] of Object.entries(tablesOf(schema))) {
    const fields = Object.entries(validator.fields ?? {})
      .filter(([name, field]) => (name === "state" || name.endsWith("State")) && stateUnion(field))
      .map(([name]) => name);
    if (fields.length) found.set(table, fields);
  }
  return found;
}

function guardDb(db: Db, owned: Map<string, string[]>): Db {
  const refuse = (what: string, advice: string): never => fail("STATE_WRITE_OUTSIDE_MACHINE", `${what}. ${advice}`);
  const tableOf = (args: unknown[], withValue: boolean) =>
    args.length >= (withValue ? 3 : 2)
      ? (args[0] as string)
      : [...owned.keys(), ...LIBRARY].find((table) => db.normalizeId(table as never, args[0] as string) !== null);
  // A library table, or (for a whole-row write) a machine's table.
  const check = (table: string | undefined, advice: string, wholeRow = true) => {
    if (table && LIBRARY.includes(table)) refuse(`${table} is the machine library's`, "Only the library writes there.");
    if (table && wholeRow && owned.has(table))
      refuse(`${owned.get(table)!.map((field) => `${table}.${field}`).join(", ")} belongs to a machine`, advice);
  };
  const forward = (method: keyof Db) => (...args: unknown[]) => (db[method] as (...rest: unknown[]) => Promise<unknown>)(...args);
  return {
    [RAW]: db,
    get: db.get.bind(db),
    query: db.query.bind(db),
    normalizeId: db.normalizeId.bind(db),
    system: db.system,
    async insert(table: string, value: Loose) {
      check(table, "Create the row with its machine's create().");
      return await db.insert(table as never, value as never);
    },
    async patch(...args: unknown[]) {
      const table = tableOf(args, true);
      check(table, "", false);
      const value = (args.length >= 3 ? args[2] : args[1]) as Loose;
      const written = table ? (owned.get(table) ?? []).filter((field) => field in value) : [];
      if (written.length) refuse(`${written.map((field) => `${table}.${field}`).join(", ")} belongs to a machine`, "Send the machine an event instead.");
      return await forward("patch")(...args);
    },
    async replace(...args: unknown[]) {
      check(tableOf(args, true), "Patch the app's own fields instead.");
      return await forward("replace")(...args);
    },
    async delete(...args: unknown[]) {
      check(tableOf(args, false), "Remove the row with its machine's remove(), or send it to a deleted state.");
      return await forward("delete")(...args);
    },
  } as unknown as Db;
}

// Cancelling a job that's running would cancel what it schedules, so only pending ones.
async function cancelIfPending(ctx: AnyCtx, job: GenericId<"_scheduled_functions">) {
  if ((await ctx.db.system.get(job))?.state.kind === "pending") await ctx.scheduler.cancel(job);
}
type TimerRow = { _id: GenericId<"machineTimers">; dueAt: number; job: GenericId<"_scheduled_functions"> };
type Eq = { eq(field: string, value: string): Eq };
type TimerQuery = { withIndex(index: string, range: (q: Eq) => Eq): { unique(): Promise<TimerRow | null> } };
const timerRow = (db: Db, machine: string, id: string, event: string) =>
  (db.query("machineTimers") as unknown as TimerQuery).withIndex("by_subject", (q) => q.eq("machine", machine).eq("subject", id).eq("event", event)).unique();

/** The args of the app's one timer mutation. */
export const timerArgs = { machine: v.string(), id: v.string(), event: v.string(), dueAt: v.number() };
type TimerArgs = ObjectType<typeof timerArgs>;

// Who sent an event: for the role check, history and `from`.
type By = { kind: "role"; role: string } | { kind: "server" } | { kind: "timer" } | { kind: "link"; machine: string; id: string };
const byText = (by: By) => (by.kind === "role" ? by.role : by.kind === "link" ? `${by.machine}:${by.id}` : by.kind);
type Fn<R> = (...args: never[]) => R;
type LooseCode = {
  callers?: Record<string, Fn<boolean | Promise<boolean>>>;
  guards?: Record<string, Fn<boolean | Promise<boolean>>>;
  effects?: Record<string, Fn<Promise<State>>>;
  links?: Record<string, { to: Fn<Targets | Promise<Targets>>; payload?: Fn<Loose> }>;
};
// A step's links and creates, shared with every link it causes: one at a
// time, at most MAX_LINK_DEPTH deep and LINK_BUDGET in all.
type Step = { id: string; depth: number; budget: { left: number }; created: Done<string>["created"]; sent: Delivery[] };
const firstStep = (id: string): Step => ({ id, depth: 0, budget: { left: LINK_BUDGET }, created: [], sent: [] });
function hop(step: Step, from: string, to: string, toId = ""): [By, Step] {
  if (step.depth + 1 > MAX_LINK_DEPTH) fail("LINK_DEPTH", `Links went ${MAX_LINK_DEPTH} deep at ${to}: are two machines telling each other forever?`);
  if (--step.budget.left < 0) fail("LINK_BUDGET", `One step sent more than ${LINK_BUDGET} links. Fan out to fewer rows, or schedule the rest.`);
  return [{ kind: "link", machine: from, id: step.id }, { id: toId, depth: step.depth + 1, budget: step.budget, created: [], sent: [] }];
}

// The runtime's side of a machine, beside its public methods. The catalog wires them together.
type Runtime = {
  name: string;
  table: string;
  field: string;
  rules: Rules;
  code: LooseCode;
  manifest: Manifest;
  catalog?: Catalog;
  sender(event: Event, server: boolean): By;
  apply(ctx: AnyCtx, id: string, event: Event, by: By, options: SendOptions<unknown>, step: Step): Promise<SendResult>;
  admit(ctx: AnyCtx, fields: Loose, event: Event, by: By): Promise<Transition | Rejected>;
  begin(ctx: AnyCtx, fields: Loose, event: Event, by: By, transition: Transition): Promise<State>;
  born(ctx: AnyCtx, id: string, state: State, transition: Transition, event: Event, by: By, step: Step): Promise<Done<string>>;
  clear(ctx: AnyCtx, id: string, state: State): Promise<void>;
};
type Catalog = { machines: Map<string, Runtime>; owned: Map<string, string[]>; timers?: ReturnType<typeof makeFunctionReference<"mutation", TimerArgs>> };
const catalogOf = (run: Runtime) => run.catalog ?? fail("UNKNOWN_MACHINE", `${run.name} isn't in a catalog: add it to defineMachines (convex/machines.ts).`);
const machinesOn = (run: Runtime) => [...catalogOf(run).machines.values()].filter((other) => other.table === run.table);

// A row is born by one event, which every machine on its table takes, each
// picking its own start state. Every start is decided before any effect runs.
async function birth(ctx: AnyCtx, run: Runtime, fields: Loose, event: Event, byOf: (machine: Runtime) => By, step: Step) {
  const starts = [];
  for (const machine of machinesOn(run)) {
    const by = byOf(machine);
    const transition = await machine.admit(ctx, fields, event, by);
    if ("status" in transition) return transition;
    starts.push({ machine, by, transition });
  }
  const states: State[] = [];
  for (const { machine, by, transition } of starts) states.push(await machine.begin(ctx, fields, event, by, transition));
  const row = { ...fields, ...Object.fromEntries(starts.map(({ machine }, index) => [machine.field, states[index]])) };
  const id = (await raw(ctx).insert(run.table as never, row as never)) as string;
  const done = [];
  for (const [index, { machine, by, transition }] of starts.entries())
    done.push(await machine.born(ctx, id, states[index], transition, event, by, { ...step, id, created: [], sent: [] }));
  const own = done[starts.findIndex(({ machine }) => machine === run)];
  return { ...own, id, created: done.flatMap((item) => item.created), sent: done.flatMap((item) => item.sent) } satisfies CreateResult;
}

function checked(validator: AnyValidator, value: unknown, db: Db, problem: string) {
  try {
    validate(validator, value, { db: reader(db), throw: true });
  } catch (error) {
    if (error instanceof ValidationError) fail(problem ? "WRONG_STATE" : "INVALID_EVENT", `${problem}${error.message}.`);
    throw error;
  }
}

/**
 * A machine on a table of `schema`. `rules` are data, which the diagrams and
 * checks read. `implementation` is the code behind each name in them:
 * `callers`, `guards`, `effects`, and each link's `to` and `payload`.
 */
export function defineMachine<Schema extends AnySchema, const C extends Rules>(
  schema: Schema,
  rules: C & NoInfer<Validate<DataModelFromSchemaDefinition<Schema>, C>>,
  implementation: NoInfer<Implementation<DataModelFromSchemaDefinition<Schema>, C>>,
): Machine<DataModelFromSchemaDefinition<Schema>, C> {
  const { name, table } = rules as Rules;
  const field = rules.field ?? "state";
  const members = stateUnion(tablesOf(schema)[table]?.validator.fields?.[field]);
  if (!members) throw new Error(`defineMachine("${name}"): ${table}.${field} must be a required v.union of v.objects tagged with \`kind: v.literal(...)\`.`);
  const code = implementation as LooseCode;
  const manifest = buildManifest(rules, field, members);
  check(rules, members, manifest, code);

  const roles = Object.keys(rules.callers ?? {});
  const groupOf = new Map(manifest.events.map((event) => [event.type, event.from]));
  const label = (kind: string) => rules.states[kind]?.label ?? kind;
  const timersOf = (kind: string) => rules.states[kind]?.timers ?? {};
  const candidates = (kind: string, type: string) => list(rules.states[kind]?.on?.[type]);
  const eventLabel = (type: string) => manifest.transitions.find((item) => item.event === type && item.label)?.label ?? type;
  const validators = new Map(manifest.events.map(({ type, from }) => [type, v.object({ type: v.literal(type), ...rules.events[from][type] }) as AnyValidator]));
  const fromOf = (by: By) => (by.kind === "link" ? { machine: by.machine, id: by.id } : undefined);
  const record = (ctx: AnyCtx, row: Loose) => raw(ctx).insert("machineHistory", { machine: name, ...row } as never);
  const rejected = (code: Rejected["code"], reasons: string[]): Rejected => ({ status: "rejected", code, reasons });

  // "Edit it" isn't possible while Building. It's possible from Ready.
  function notAccepted(kind: string, type: string) {
    if (manifest.states.find((state) => state.kind === kind)?.final) return `${label(kind)} is final. Nothing more can happen.`;
    const from = manifest.states.filter((state) => candidates(state.kind, type).length).map((state) => state.label);
    return from.length ? `"${eventLabel(type)}" isn't possible while ${label(kind)}. It's possible from ${from.join(", ")}.` : `"${eventLabel(type)}" isn't possible in this machine.`;
  }
  async function loadRow(db: Db, id: string): Promise<Loose | null> {
    const normal = db.normalizeId(table as never, id);
    const row = normal && ((await db.get(normal)) as Loose | null);
    if (row && !members!.has((row[field] as State | undefined)?.kind as string))
      fail("UNKNOWN_STATE", `${table} ${id}'s ${field} is ${JSON.stringify(row[field])}, which isn't one of ${name}'s states.`);
    return row;
  }
  // The role check: `send` and `create` run it before any guard, and `inspect` to pick the events it lists.
  async function allowed(ctx: AnyCtx, by: By, row: Loose) {
    if (by.kind !== "role" || (await code.callers![by.role](...([guardCtx(ctx), row] as never[])))) return null;
    return rejected("not_allowed", [rules.callers![by.role]]);
  }
  /** No writes. Guards run in order and stop at the first that fails, so the reads are only what the path needed. */
  async function decide(ctx: AnyCtx, kind: string, args: Loose, event: Event): Promise<Transition | Rejected> {
    const options = candidates(kind, event.type);
    if (!options.length) return rejected("not_accepted", [notAccepted(kind, event.type)]);
    const reasons = new Set<string>();
    for (const transition of options) {
      let blocked: string | undefined;
      for (const guard of list(transition.guard))
        if (!(await code.guards![guard](...([guardCtx(ctx), { ...args, event }] as never[])))) {
          blocked = guard;
          break;
        }
      if (blocked === undefined) return transition;
      reasons.add(rules.guards![blocked]);
    }
    return rejected("guard_blocked", [...reasons]);
  }

  // Runs the transition's effect, with a `create` for the machines it
  // declares, and checks it returned the whole state it goes to.
  async function effect(ctx: AnyCtx, transition: Transition, args: Loose & { state?: State; event: Event }, step: Step | null) {
    const to = transition.to ?? args.state!.kind;
    const creates = list(transition.creates);
    const created = new Set<string>();
    let creating = false;
    const create = async (machine: unknown, fields: Loose, event: Event) => {
      const target = machine as Runtime;
      if (!step || !creates.includes(target.name))
        fail("UNDECLARED_CREATE", `${name}'s ${args.event.type} step created a ${target.name}, but its transition doesn't declare \`creates: "${target.name}"\`.`);
      if (creating) fail("CONCURRENT_SEND", `${name}'s effect created two rows at once. Await each create in turn.`);
      creating = true;
      try {
        const [by, next] = hop(step, name, target.name);
        const result = await birth(ctx, target, fields, event, () => by, next);
        if (result.status !== "done") fail("LINK_REFUSED", `${name} created a ${target.name}, and its start refused ${event.type}: ${result.reasons.join(" ")}`);
        created.add(target.name);
        step.created.push({ machine: target.name, id: result.id }, ...result.created);
        step.sent.push(...result.sent);
        return result.id;
      } finally {
        creating = false;
      }
    };
    const run = transition.effect ? code.effects![transition.effect] : undefined;
    const db = guardDb(raw(ctx), catalogOf(runtime).owned);
    const next = run ? await run(...([{ ...ctx, db }, { ...args, to, create }] as never[])) : transition.to ? { kind: to } : args.state!;
    for (const machine of creates)
      if (!created.has(machine)) fail("UNDECLARED_CREATE", `${name}'s ${args.event.type} step declares \`creates: "${machine}"\`, but its effect didn't create one.`);
    if (next?.kind !== to) fail("WRONG_STATE", `${name}'s ${transition.effect} effect returned ${JSON.stringify(next?.kind)} for a step to "${to}". Return the whole state, { kind: "${to}", ... }.`);
    checked(members!.get(to)!, next, raw(ctx), `${name}'s ${transition.effect} effect returned a "${to}" the schema refuses: `);
    return next;
  }

  // Leaving a state cancels its timers and entering one arms them. Staying
  // put keeps them, except an `at` timer whose field changed: it moves.
  async function syncTimers(ctx: AnyCtx, id: string, before: State | null, after: State) {
    const moved = before?.kind !== after.kind;
    const due = (timer: TimerRule) => moved || ("at" in timer && before?.[timer.at] !== after[timer.at]);
    const db = raw(ctx);
    for (const [event, timer] of Object.entries(before ? timersOf(before.kind) : {})) {
      const row = due(timer) ? await timerRow(db, name, id, event) : null;
      if (row) await Promise.all([db.delete(row._id), cancelIfPending(ctx, row.job)]);
    }
    for (const [event, timer] of Object.entries(timersOf(after.kind)).filter(([, timer]) => due(timer))) {
      const dueAt = "at" in timer ? (after[timer.at] as number) : Date.now() + timer.after;
      const job = await ctx.scheduler.runAt(dueAt, catalogOf(runtime).timers!, { machine: name, id, event, dueAt });
      await db.insert("machineTimers", { machine: name, subject: id, event, dueAt, job });
    }
  }

  // After a step is saved: its history, then its links, so each receiver
  // sees this row's new state. A refused link throws, rolling back every
  // machine, unless it's declared `onRefused: "ignore"`: then it's recorded here.
  async function finish(ctx: AnyCtx, id: string, before: State | null, next: State, transition: Transition, event: Event, by: By, step: Step): Promise<Done<string>> {
    const history = await record(ctx, { subject: id, event: event.type, from: before?.kind ?? "start", to: next.kind, by: byText(by) });
    const ignored: string[] = [];
    for (const send of list(transition.sends)) {
      const db = raw(ctx);
      const args = { db: reader(db), id, row: await db.get(id as GenericId<string>), state: before ?? undefined, next, event };
      const link = code.links![`${send.machine}.${send.event}`];
      const target = catalogOf(runtime).machines.get(send.machine)!;
      const linked = { ...link.payload?.(...([args] as never[])), type: send.event };
      for (const targetId of list(await link.to(...([args] as never[])))) {
        const [linkBy, linkStep] = hop(step, name, target.name, targetId);
        const result = (await target.apply(ctx, targetId, linked, linkBy, {}, linkStep)) as Done<string> | Rejected;
        if (result.status === "done") {
          step.sent.push({ machine: target.name, id: targetId, event: send.event, status: "done", to: result.to }, ...result.sent);
          step.created.push(...result.created);
          continue;
        }
        const why = `${send.machine} ${targetId} refused ${send.event}: ${result.reasons.join(" ")}`;
        if (send.onRefused !== "ignore") fail("LINK_REFUSED", `${name}'s ${event.type} step sent ${send.event}, and ${why}`);
        ignored.push(why);
        step.sent.push({ machine: send.machine, id: targetId, event: send.event, status: "ignored", reasons: result.reasons });
      }
    }
    if (ignored.length) await raw(ctx).patch(history, { ignored } as never);
    return { status: "done", from: before?.kind ?? "start", to: next.kind, created: step.created, sent: step.sent };
  }

  async function inspect(ctx: AnyCtx, id: string, given: Event[] = []) {
    const db = raw(ctx);
    const row = await loadRow(db, id);
    if (!row) return null;
    const state = row[field] as State;
    const events: NextStep[] = [];
    for (const role of roles) {
      if (await allowed(ctx, { kind: "role", role }, row)) continue;
      for (const [type, fields] of Object.entries(rules.events[role] ?? {})) {
        const first = candidates(state.kind, type)[0];
        const tried = given.find((item) => item.type === type);
        const decision = !tried && first && Object.keys(fields).length ? null : await decide(ctx, state.kind, { id, row, state, from: undefined }, tried ?? { type });
        const refused = decision && "status" in decision ? decision : null;
        events.push({
          event: type,
          label: first?.label ?? eventLabel(type),
          to: decision && !refused ? ((decision as Transition).to ?? null) : (first?.to ?? null),
          allowed: decision ? !refused : "needs_input",
          ...(refused ? { code: refused.code as NextStep["code"], reasons: refused.reasons } : { reasons: [] }),
        });
      }
    }
    const timers = [];
    for (const event of Object.keys(timersOf(state.kind))) {
      const timer = await timerRow(db, name, id, event);
      if (timer) timers.push({ event, dueAt: timer.dueAt, job: (await db.system.get(timer.job))?.state.kind ?? "missing" });
    }
    return { kind: state.kind, label: label(state.kind), events, timers };
  }

  const validator = (group: string) => {
    const events = manifest.events.filter((event) => event.from === group).map((event) => validators.get(event.type)!);
    return events.length === 1 ? events[0] : v.union(...(events as never[]));
  };
  const create = (ctx: AnyCtx, fields: Loose, event: Event, server: boolean) =>
    exclusive(ctx, () => birth(ctx, runtime, fields, event, (machine) => machine.sender(event, server), firstStep("")));
  const send = (ctx: AnyCtx, id: string, event: Event, options: SendOptions<unknown> = {}, server: boolean) =>
    exclusive(ctx, () => runtime.apply(ctx, id, event, runtime.sender(event, server), options, firstStep(id)));

  // One object: the public methods (typed as Machine), and the runtime's.
  const runtime = {
    name,
    table,
    field,
    rules,
    code,
    manifest,
    implementation,
    events: Object.fromEntries([...roles, ...(rules.events.server ? ["server"] : [])].map((group) => [group, validator(group)])),
    create: (ctx: AnyCtx, fields: Loose, event: Event) => create(ctx, fields, event, false),
    createServer: (ctx: AnyCtx, fields: Loose, event: Event) => create(ctx, fields, event, true),
    send: (ctx: AnyCtx, id: string, event: Event, options?: SendOptions<unknown>) => send(ctx, id, event, options, false),
    sendServer: (ctx: AnyCtx, id: string, event: Event, options?: SendOptions<unknown>) => send(ctx, id, event, options, true),
    inspect,
    remove: (ctx: AnyCtx, id: string) =>
      exclusive(ctx, async () => {
        const row = (await loadRow(raw(ctx), id)) ?? fail("NOT_FOUND", `No ${table} row ${id}.`);
        for (const other of machinesOn(runtime)) await other.clear(ctx, id, row[other.field] as State);
        await raw(ctx).delete(id as GenericId<string>);
      }),

    // Who may send this event this way: a role (send), or internal code (sendServer).
    sender(event: Event, server: boolean): By {
      const group = groupOf.get(event.type);
      if (group === undefined) fail("INVALID_EVENT", `${name} has no event "${event.type}" that a caller can send.`);
      if (!roles.includes(group) && group !== "server") fail("INVALID_EVENT", `${name}'s ${event.type} is sent by ${group}'s links, not by callers.`);
      if (group === "server" && !server) fail("INVALID_EVENT", `${event.type} is a server event: send it with ${name}.sendServer, from an internalMutation.`);
      return server ? { kind: "server" } : { kind: "role", role: group };
    },

    async apply(ctx: AnyCtx, id: string, event: Event, by: By, options: SendOptions<unknown>, step: Step): Promise<SendResult> {
      const db = raw(ctx);
      if (by.kind !== "timer") checked(validators.get(event.type)!, event, db, "");
      const row = await loadRow(db, id);
      if (!row && by.kind === "link") return rejected("not_accepted", [`No ${table} row ${id}.`]);
      if (!row) fail("NOT_FOUND", `No ${table} row ${id}.`);
      const state = row[field] as State;
      const refused = await allowed(ctx, by, row);
      if (refused) return refused;
      if (options.expectedState !== undefined && !same(options.expectedState, state)) return { status: "stale" };
      const args = { id, row, state, from: fromOf(by) };
      const transition = await decide(ctx, state.kind, args, event);
      if ("status" in transition) {
        // A timer's event the state refused: nobody else would see it.
        if (by.kind === "timer") await record(ctx, { subject: id, event: event.type, from: state.kind, to: state.kind, by: "timer", refused: transition.reasons.join(" ") });
        return transition;
      }
      const next = await effect(ctx, transition, { ...args, event }, step);
      // Staying put with nothing changed writes nothing, so nothing reading the row re-runs.
      if (!same(next, state)) await db.patch(id as GenericId<string>, { [field]: next } as never);
      await syncTimers(ctx, id, state, next);
      return await finish(ctx, id, state, next, transition, event, by, step);
    },

    async admit(ctx: AnyCtx, fields: Loose, event: Event, by: By) {
      if (by.kind === "link" && groupOf.get(event.type) !== by.machine) fail("INVALID_EVENT", `${name} doesn't take ${event.type} from ${by.machine}.`);
      checked(validators.get(event.type)!, event, raw(ctx), "");
      return (await allowed(ctx, by, fields)) ?? (await decide(ctx, "start", { id: undefined, row: fields, state: undefined, from: fromOf(by) }, event));
    },
    begin: (ctx: AnyCtx, fields: Loose, event: Event, by: By, transition: Transition) =>
      effect(ctx, transition, { id: undefined, row: fields, state: undefined, from: fromOf(by), event }, null),
    async born(ctx: AnyCtx, id: string, state: State, transition: Transition, event: Event, by: By, step: Step) {
      await syncTimers(ctx, id, null, state);
      return await finish(ctx, id, null, state, transition, event, by, step);
    },

    async clear(ctx: AnyCtx, id: string, state: State) {
      for (const event of Object.keys(timersOf(state.kind))) {
        const timer = await timerRow(raw(ctx), name, id, event);
        if (timer) await Promise.all([raw(ctx).delete(timer._id), cancelIfPending(ctx, timer.job)]);
      }
      await record(ctx, { subject: id, event: "remove", from: state.kind, to: "removed", by: "app" });
    },
  } satisfies Runtime & Record<string, unknown> as Runtime & Record<string, unknown>;
  return runtime as unknown as Machine<DataModelFromSchemaDefinition<Schema>, C>;
}

// -------------------------------------------------------------- The catalog

/**
 * Every machine, in one list. The timer mutation, the write guard, the
 * diagrams and the checks all take them from here. Throws if a state field
 * in the schema has no machine, or two; if a link or a create doesn't line
 * up; or if a name is reserved. `timers` is the timer mutation's path.
 */
export function defineMachines<Schema extends AnySchema>(schema: Schema, machines: readonly AnyMachine[], options: { timers?: string } = {}) {
  type DM = DataModelFromSchemaDefinition<Schema>;
  const runtimes = machines as unknown as Runtime[];
  const byName = new Map(runtimes.map((run) => [run.name, run]));
  const owned = stateFields(schema);
  const problems = checkLinks(runtimes.map((run) => run.manifest));
  for (const table of LIBRARY) if (!tablesOf(schema)[table]) problems.push(`The schema needs \`...machineTables\`: ${table} is missing.`);
  for (const [table, fields] of owned)
    for (const field of fields) {
      const holders = runtimes.filter((run) => run.table === table && run.field === field).map((run) => run.name);
      if (!holders.length) problems.push(`${table}.${field} holds a state union, but no machine in the catalog is on it.`);
      if (holders.length > 1) problems.push(`${table}.${field} belongs to ${holders.join(" and ")}: a state field has one machine.`);
    }
  const starts = (run: Runtime) => run.manifest.transitions.filter((item) => item.from === "start").map((item) => item.event).sort().join(", ");
  for (const run of runtimes) {
    if (runtimes.filter((other) => other.name === run.name).length > 1) problems.push(`Two machines are named "${run.name}".`);
    // Machines on one row are born together, by one event.
    const sibling = runtimes.find((other) => other !== run && other.table === run.table && starts(other) !== starts(run));
    if (sibling) problems.push(`${[run.name, sibling.name].sort().join(" and ")} share ${run.table}, so their rows are born by one event: their starts must take the same events.`);
    if (!owned.get(run.table)?.includes(run.field)) problems.push(`${run.name}'s ${run.table}.${run.field} isn't a state union in this schema.`);
    for (const role of Object.keys(run.rules.callers ?? {})) if (byName.has(role)) problems.push(`${run.name}'s role "${role}" is also a machine's name.`);
    if (!options.timers && run.manifest.states.some((state) => state.timers.length))
      problems.push(`${run.name} has timers, so pass \`timers\`: the timer mutation's path, like "machines:fire".`);
    for (const { sends } of run.manifest.transitions)
      for (const send of sends) {
        const fields = Object.values(byName.get(send.machine)?.rules.events[run.name]?.[send.event] ?? {}) as AnyValidator[];
        if (fields.some((item) => item.isOptional === "required") && !run.code.links?.[`${send.machine}.${send.event}`]?.payload)
          problems.push(`${run.name} sends ${send.event} to ${send.machine}, which takes a payload, but the link has no \`payload\`.`);
      }
  }
  if (problems.length) throw new Error(`defineMachines:\n- ${[...new Set(problems)].join("\n- ")}`);
  const catalog: Catalog = { machines: byName, owned, timers: options.timers ? makeFunctionReference<"mutation", TimerArgs>(options.timers) : undefined };
  for (const run of runtimes) run.catalog = catalog;

  return {
    /** Every machine's manifest, for the diagrams. */
    manifests: runtimes.map((run) => run.manifest),
    /** For the app's `mutation` and `internalMutation` (with customCtx): a db that can't write a machine's state. */
    guard: (ctx: { db: unknown }) => ({ db: guardDb(raw(ctx), owned) as unknown as GuardedDb<DM> }),
    /** The timer mutation's handler: `internalMutation({ args: timerArgs, handler: machines.fire })`. */
    fire: (ctx: GenericMutationCtx<DM>, args: TimerArgs): Promise<SendResult> =>
      exclusive(ctx, async () => {
        const run = byName.get(args.machine) ?? fail("UNKNOWN_MACHINE", `No machine "${args.machine}" in the catalog for this timer.`);
        const db = raw(ctx);
        const timer = await timerRow(db, args.machine, args.id, args.event);
        // Superseded: its state was left, or its `at` field moved it.
        if (!timer || timer.dueAt !== args.dueAt) return { status: "stale" };
        await db.delete(timer._id);
        if (!db.normalizeId(run.table as never, args.id) || !(await db.get(args.id as GenericId<string>))) return { status: "stale" };
        // One delivery. If the step throws, all of this rolls back: the timer
        // stays pending and its job shows as failed, until rearmTimer.
        return await run.apply(ctx as unknown as AnyCtx, args.id, { type: args.event }, { kind: "timer" }, {}, firstStep(args.id));
      }),
    /** Schedules a pending timer's delivery again, at its due time (now, if that's past). For an operator. */
    async rearmTimer(ctx: GenericMutationCtx<DM>, args: { machine: string; id: string; event: string }) {
      const db = raw(ctx);
      const timer = (await timerRow(db, args.machine, args.id, args.event)) ?? fail("NOT_FOUND", `${args.machine} ${args.id} has no pending ${args.event} timer.`);
      await cancelIfPending(ctx as unknown as AnyCtx, timer.job);
      await db.patch(timer._id, { job: await ctx.scheduler.runAt(timer.dueAt, catalog.timers!, { ...args, dueAt: timer.dueAt }) } as never);
    },
  };
}

// --------------------------------------------------- Checks and manifest

function buildManifest(rules: Rules, field: string, members: Map<string, AnyValidator>): Manifest {
  return {
    name: rules.name,
    table: rules.table,
    field,
    states: [...members].map(([kind, member]) => {
      const timers = Object.entries(rules.states[kind]?.timers ?? {}).map(([event, timer]) => ({ event, ...timer }));
      const data = Object.keys(member.fields!).filter((key) => key !== "kind");
      return { kind, label: rules.states[kind]?.label ?? kind, data, final: !rules.states[kind]?.on && !timers.length, timers };
    }),
    events: Object.entries(rules.events).flatMap(([from, events]) => Object.keys(events).map((type) => ({ type, from }))),
    roles: { ...rules.callers },
    guards: { ...rules.guards },
    transitions: ["start", ...members.keys()].flatMap((from) =>
      Object.entries(rules.states[from]?.on ?? {}).flatMap(([event, entry]) =>
        list<Transition>(entry).map((item) => ({
          from,
          event,
          to: item.to ?? null,
          guards: list(item.guard),
          ...(item.effect ? { effect: item.effect } : {}),
          sends: list(item.sends).map((send) => ({ machine: send.machine, event: send.event, onRefused: send.onRefused ?? "rollback" })),
          creates: list(item.creates),
          ...(item.label ? { label: item.label } : {}),
        })),
      ),
    ),
  };
}

/** Throws on the mistakes the types can't see, or that plain JS makes. */
function check(rules: Rules, members: Map<string, AnyValidator>, manifest: Manifest, code: LooseCode) {
  const problems: string[] = [];
  const kinds = new Set(members.keys());
  const events = new Map(manifest.events.map((event) => [event.type, event.from]));
  const roles = Object.keys(rules.callers ?? {});
  const timers = Object.values(rules.states).flatMap((state) => Object.keys(state.timers ?? {}));
  if (manifest.field !== "state" && !manifest.field.endsWith("State")) problems.push(`The field "${manifest.field}" should be \`state\`, or \`<name>State\`.`);
  for (const word of [rules.name, ...roles, ...kinds, ...events.keys(), ...timers]) if (RESERVED.includes(word)) problems.push(`"${word}" is reserved, so it can't be a name.`);
  if (manifest.events.length !== new Set(events.keys()).size) problems.push(`An event is declared under two senders: each event has one.`);
  for (const role of roles) {
    if (!rules.events[role]) problems.push(`Role "${role}" sends no events.`);
    if (!code.callers?.[role]) problems.push(`Role "${role}" has no code in \`callers\`.`);
  }
  if (!rules.states.start?.on) problems.push(`It needs \`states.start\`: the events a row is born by.`);
  for (const kind of kinds) if (!rules.states[kind]) problems.push(`State "${kind}" (from the schema) has no rules.`);
  for (const kind of Object.keys(rules.states)) if (kind !== "start" && !kinds.has(kind)) problems.push(`"${kind}" isn't a state in the schema's union.`);
  for (const [kind, rule] of Object.entries(rules.states))
    for (const [timer, spec] of Object.entries(rule.timers ?? {})) {
      if (events.has(timer)) problems.push(`"${kind}"'s timer ${timer} has the name of an event.`);
      const at = "at" in spec ? members.get(kind)?.fields?.[spec.at] : undefined;
      if ("at" in spec && (at?.kind !== "float64" || at.isOptional !== "required"))
        problems.push(`"${kind}"'s timer ${timer} is at "${spec.at}", which isn't a required number field of its data.`);
      if (!manifest.transitions.some((item) => item.event === timer && item.from === kind)) problems.push(`"${kind}"'s timer ${timer} has no transition.`);
    }
  for (const item of manifest.transitions) {
    const where = `"${item.from}" on ${item.event}`;
    if (!events.has(item.event) && !Object.keys(rules.states[item.from]?.timers ?? {}).includes(item.event)) problems.push(`${where}: no such event, or timer of this state.`);
    if (item.to !== null && !kinds.has(item.to)) problems.push(`${where} goes to unknown state "${item.to}".`);
    if (item.from === "start" && item.to === null) problems.push(`${where} needs \`to\`: the state the row starts in.`);
    if (item.from === "start" && item.creates.length) problems.push(`${where} can't create: its row doesn't exist yet.`);
    if (item.to !== null && !item.effect && Object.keys(members.get(item.to)?.fields ?? {}).length > 1)
      problems.push(`${where} enters "${item.to}", which has data, so it needs an effect that returns it.`);
    if (item.creates.length && !item.effect) problems.push(`${where} creates, but only an effect can: it has none.`);
    for (const guard of item.guards) if (!rules.guards?.[guard]) problems.push(`${where} uses undeclared guard "${guard}".`);
    if (item.effect && !code.effects?.[item.effect]) problems.push(`Effect "${item.effect}" has no code.`);
    for (const send of item.sends) if (!code.links?.[`${send.machine}.${send.event}`]) problems.push(`Link "${send.machine}.${send.event}" has no code in \`links\`.`);
  }
  for (const guard of Object.keys(rules.guards ?? {})) if (!code.guards?.[guard]) problems.push(`Guard "${guard}" has no code.`);
  for (const type of events.keys()) if (!manifest.transitions.some((item) => item.event === type)) problems.push(`Event ${type} isn't handled by any state.`);
  if (problems.length) throw new Error(`defineMachine("${rules.name}"):\n- ${problems.join("\n- ")}`);
}

/**
 * The links across machines: each `sends` names a machine that takes that
 * event from the sender, each `creates` a machine whose start takes an event
 * from the creator, and each event a machine takes from another is sent.
 * `defineMachines` runs it.
 */
export function checkLinks(machines: Manifest[]): string[] {
  const problems: string[] = [];
  const byName = new Map(machines.map((machine) => [machine.name, machine]));
  const takes = (target: Manifest, from: string, event: string) => target.events.some((item) => item.type === event && item.from === from);
  const starts = (target: Manifest, from: string) => target.transitions.filter((item) => item.from === "start" && takes(target, from, item.event));
  for (const machine of machines) {
    for (const item of machine.transitions) {
      const where = `${machine.name} ${item.from} on ${item.event}`;
      for (const name of item.creates)
        if (!byName.has(name)) problems.push(`${where} creates "${name}", which isn't defined.`);
        else if (!starts(byName.get(name)!, machine.name).length) problems.push(`${where} creates a ${name}, whose start takes no event from ${machine.name}.`);
      for (const { machine: target, event } of item.sends)
        if (!byName.has(target)) problems.push(`${where} sends to "${target}", which isn't defined.`);
        else if (!takes(byName.get(target)!, machine.name, event)) problems.push(`${where} sends ${event} to ${target}, which doesn't take it from ${machine.name}.`);
    }
    for (const { type, from } of machine.events) {
      if (from === "server" || from in machine.roles) continue;
      const sender = byName.get(from);
      const sent = sender?.transitions.some(
        (item) =>
          item.sends.some((send) => send.machine === machine.name && send.event === type) ||
          (item.creates.includes(machine.name) && starts(machine, from).some((start) => start.event === type)),
      );
      if (!sender) problems.push(`${machine.name} takes ${type} from "${from}", which isn't a role or a defined machine.`);
      else if (!sent) problems.push(`${machine.name} takes ${type} from ${from}, which never sends it.`);
    }
  }
  return problems;
}
