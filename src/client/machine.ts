// State machines for Convex.
//
// A machine's states are a union in the app's schema, tagged with `kind`, on
// a field named `state` (or `<name>State` when a row holds several). Its
// timers are deadline fields in its states, which one Batch Worker loop in
// this package's component delivers (the catalog's `timers`). Its history,
// and the timers whose delivery is failing, are kept there too. The rules are data: who sends each
// event, what each state does with it, its timers, the links it sends. The
// code behind them is the second argument. The runtime runs the manifest the
// diagrams are drawn from, in the caller's own transaction:
//
//   create(ctx, fields, event)    a row is born by an event: a start transition picks its first state (throws ConvexError on refusal)
//   send(ctx, id, event)          an event, after its role's check. `server` events need the internal ctx (throws ConvexError on refusal)
//   tryCreate(ctx, fields, event) like create, returning `{ status: "done", ... } | { status: "rejected", ... }` instead of throwing on refusal
//   trySend(ctx, id, event)       like send, returning `{ status: "done", ... } | { status: "rejected", ... }` instead of throwing on refusal
//   inspect(ctx, id)              what this caller may do now, and why not, without writing
//   survey(ctx, id)              internal code: every event its state takes, whoever sends it, decided the same way
//   purge(ctx, id, options)      internal code: delete a row in a final state (or drop its history and failing timers)
//   purgeMany(ctx, ids, options) internal code: delete a batch of rows atomically in one transaction
//
// And the catalog's functions, which `defineFunctions()` registers for the
// app to export: `deliverEvent` (the loop's deliveries and `ignore` links),
// `findDueTimers` and `deliverDueTimers` (the loop), `listFailingTimers`,
// `retryFailingTimers`, `pruneHistory` and `deleteSubjectHistory` (an operator's), and
// `wakeTimerLoop` (for code that writes deadlines itself).
//
// `decide` is the one code path send and inspect share, so inspect predicts
// the role check and the transition send would take (LBI #635). It can't
// foresee an effect, a create or a rollback link failing.
import type { Auth, DataModelFromSchemaDefinition, DocumentByName, FunctionReference, FunctionReturnType, PaginationOptions, PaginationResult } from "convex/server";
import type { GenericDataModel, GenericDatabaseReader, GenericDatabaseWriter, MutationBuilder, QueryBuilder } from "convex/server";
import type { GenericMutationCtx, GenericQueryCtx, SchemaDefinition, TableNamesInDataModel, WithoutSystemFields } from "convex/server";
import { createFunctionHandle, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric } from "convex/server";
import { compareValues, ConvexError, convexToJson, jsonToConvex, v, type GenericId, type Infer, type ObjectType } from "convex/values";
import type { PropertyValidators, Validator, Value } from "convex/values";
import { defineBatchWorkerValidators } from "@convex-dev/batch-worker";
import { customMutation, customQuery } from "convex-helpers/server/customFunctions";
import { validate, ValidationError } from "convex-helpers/validators";
import type { ComponentApi } from "../component/_generated/component.js";
import { entry, TIMER_WORKER } from "../component/schema.js";
import { makeViewer, viewerArgs, type ViewerChecks } from "./viewer.js";

// ------------------------------------------------------------- History

/** One fact from a row's history, as `listHistory()` returns it. */
export const historyEntry = entry;
export type HistoryEntry = Infer<typeof entry>;

// No role, machine, state, event or timer may be one of these, and each is a
// plain identifier, so it reads the same in history, errors and diagrams.
const RESERVED = ["start", "server", "timer"];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ------------------------------------------------------------------ Rules

type Transition = {
  to?: string; // the state it goes to. Leave it out to stay put
  guard?: string | readonly string[]; // named guards, checked in order: all must pass
  effect?: string; // does the step's work, and returns the whole next state
  job?: string | readonly string[]; // named background jobs (Workpool, Workflow, Resend, scheduler) flushed once the outer step succeeds
  sends?: readonly LinkRule[]; // links the library sends once the step is saved (`links` finds their rows)
  creates?: CreateRule | readonly CreateRule[]; // rows its effect creates, one or more of each, with the `create` it's given
  description?: string; // why it happens, and what it means, in plain words (see `Described`)
};
/**
 * A link, and what its receiver refusing it does. "rollback": the receiver
 * steps inline, and its refusal throws LINK_REFUSED, so both steps happen or
 * neither does. "ignore": a refusal over there doesn't undo this step. The
 * receiver steps in its own sub-transaction, and if it refuses, or a
 * rollback link below it is refused, its writes are undone, this step
 * stands, and history records why. Anything else it throws (a bug, its own
 * link limits, Convex's) fails this step, as it would inline.
 */
type LinkRule = { machine: string; event: string; onRefused: "rollback" | "ignore" };
/** A row of `machine` that the effect creates, born by its start event `event`. */
type CreateRule = { machine: string; event: string };
type OnRules = Record<string, Transition | readonly Transition[]>;
/**
 * Sends the state its event at the time in its deadline field `at`, a
 * required number in its data, which the effect entering it sets. With
 * `after`, the library owns that field: it sets it to `after` ms from now on
 * entering the state and on each firing (so a timer whose step stays put
 * repeats), and keeps it while the state stays put, whatever an effect returns.
 */
type TimerRule = { at: string; after?: number } & Described;
/**
 * What a machine, a state, a transition or a timer means, in a plain
 * sentence for someone learning the system, not its code: the diagrams and
 * the viewer show it, so they explain the app as well as draw it. Optional,
 * and `listMissingDescriptions` lists what has none. Events have none: their
 * objects are payloads, where `description` would be a field.
 */
type Described = { description?: string };
type Rules = Described & {
  name: string;
  table: string;
  field?: string; // `state` (the default), or `<name>State` when a row holds several machines
  history?: boolean; // false: nothing is recorded, and it never calls the history component. Refusals and ignored links are logged instead
  callers?: Record<string, string>; // the roles callers send events as, each with the sentence a refused caller gets
  events: Record<string, Record<string, PropertyValidators>>; // by who sends them: a role, `server`, or another machine (no payload)
  guards?: Record<string, string>; // each guard's "why not"
  states: Record<string, Described & { timers?: Record<string, TimerRule>; on?: OnRules }>; // `start`, and every state. `{}` is final. `start` isn't a state, so its transitions carry the descriptions
};

// ------------------------------------------------- The internal ctx's brand

// Only the internalMutation builder that defineMachines returns puts it on a
// ctx, and nothing outside this module can add it. Clients can't call
// internal functions, so `server` events, purge and the operator's functions
// can't be reached from one through the library.
const INTERNAL: unique symbol = Symbol("convex-machines.internal");
/** The ctx of the app's internalMutation or internalQuery (the catalog's builders): it may send `server` events, purge, and read what's for operators. */
export type InternalCtx = { readonly [INTERNAL]: true };
const isInternal = (ctx: object) => (ctx as Record<symbol, unknown>)[INTERNAL] === true;
function internalOnly(ctx: object, what: string) {
  if (!isInternal(ctx)) fail("INTERNAL_ONLY", `${what} runs from internal code: a function built with the app's internalMutation (convex/functions.ts).`);
}

// ----------------------------------------------- Types read off the schema

type DM0 = GenericDataModel;
/** No keys: the type-level `{}`. */
type Empty = Record<never, never>;
type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;
type Item<T> = T extends readonly (infer U)[] ? U : T;
type NameOf<C> = C extends { name: infer N extends string } ? N : string;
type TableOf<C> = C extends { table: infer T extends string } ? T : never;
type FieldOf<C> = C extends { field: infer F extends string } ? F : "state";
type DocOf<DM extends DM0, C> = TableOf<C> extends TableNamesInDataModel<DM> ? DocumentByName<DM, TableOf<C>> : never;
/** The machine's union: the value of its state field. */
type StateOf<DM extends DM0, C> = DocOf<DM, C>[FieldOf<C> & keyof DocOf<DM, C>];
type KindOf<DM extends DM0, C> = StateOf<DM, C> extends infer U ? (U extends { kind: infer K extends string } ? K : never) : never;
type Member<DM extends DM0, C, K> = Extract<StateOf<DM, C>, { kind: K }>;
/** A state's deadline fields the library writes: those of its timers with both `at` and `after`. */
type OwnedAt<C, K> = K extends keyof StatesOf<C>
  ? { [T in keyof TimersOf<StatesOf<C>[K]>]: TimersOf<StatesOf<C>[K]>[T] extends { at: infer F extends string; after: number } ? F : never }[keyof TimersOf<StatesOf<C>[K]>]
  : never;
/** Whether entering a state needs an effect: it has data the library doesn't fill. */
type HasData<DM extends DM0, C, K> = [Exclude<keyof Member<DM, C, K>, "kind" | OwnedAt<C, K>>] extends [never] ? false : true;
/**
 * A table's state fields: `state` or `<name>State`, holding a union tagged
 * with `kind`. `Free` is the catalog's `notMachines`, as "table.field": those
 * are left out, as the app writes them. `-?`, or an optional field adds
 * `undefined` to the list, and a plain table would read as a machine's. A
 * `kind` typed as any `string` isn't a tag, as `stateUnion` wants literals.
 */
type StateFieldsOf<DM extends DM0, T, Free extends string = never> = T extends TableNamesInDataModel<DM>
  ? {
      [F in keyof DocumentByName<DM, T>]-?: F extends "state" | `${string}State`
        ? `${T}.${F & string}` extends Free
          ? never
          : DocumentByName<DM, T>[F] extends { kind: infer K extends string }
            ? string extends K
              ? never
              : F
            : never
        : never;
    }[keyof DocumentByName<DM, T>] &
      string
  : never;
/** Every state field in the schema, as "table.field": what `notMachines` takes. */
type StatePaths<DM extends DM0> = { [T in TableNamesInDataModel<DM>]: `${T}.${StateFieldsOf<DM, T>}` }[TableNamesInDataModel<DM>];
/** The rows a step created, by table: `{ versions: [id] }`. Only machines' tables have rows a step creates. */
type Created<DM extends DM0> = { [T in TableNamesInDataModel<DM> as [StateFieldsOf<DM, T>] extends [never] ? never : T]?: GenericId<T>[] };
/** A new row's own fields, what `create` takes: its machines pick their states. */
type FieldsOf<DM extends DM0, C> = Expand<Omit<WithoutSystemFields<DocOf<DM, C>>, StateFieldsOf<DM, TableOf<C>>>>;

type EventsOf<C> = C extends { events: infer E } ? E : Empty;
type StatesOf<C> = C extends { states: infer S } ? S : Empty;
type OnOf<R> = R extends { on: infer O } ? O : Empty;
type TimersOf<R> = R extends { timers: infer T } ? T : Empty;
type RoleNames<C> = keyof (C extends { callers: infer R } ? R : Empty) & string;
type GuardNames<C> = keyof (C extends { guards: infer G } ? G : Empty) & string;
type EventUnion<P> = {
  [K in keyof P & string]: Expand<{ type: K } & (P[K] extends PropertyValidators ? ObjectType<P[K]> : Empty)>;
}[keyof P & string];
/** The events a group sends: a role, "server", or a machine's name. */
type EventFrom<C, G> = G extends keyof EventsOf<C> ? EventUnion<EventsOf<C>[G]> : never;
/** Its roles' events: what any ctx may send, after the role's check. */
type RoleEvent<C> = EventFrom<C, RoleNames<C>>;
// A `server` event from a ctx without the brand: the property it lacks says why.
type NeedsInternal<C> = EventFrom<C, "server"> extends { type: infer T } ? { type: T; "server events are sent from the app's internalMutation": never } : never;
/** What `send` and `create` take from a ctx: its roles' events, and with the internal ctx, its `server` events too. */
type CallerEvent<C, X> = RoleEvent<C> | (X extends InternalCtx ? EventFrom<C, "server"> : NeedsInternal<C>);
type EventNames<C> = { [K in keyof EventsOf<C>]: keyof EventsOf<C>[K] & string }[keyof EventsOf<C>];
type TimerNames<C> = { [S in keyof StatesOf<C>]: keyof TimersOf<StatesOf<C>[S]> & string }[keyof StatesOf<C>];
type AnyEvent<C> =
  | { [K in keyof EventsOf<C>]: EventUnion<EventsOf<C>[K]> }[keyof EventsOf<C>]
  | (TimerNames<C> extends infer N ? (N extends string ? { type: N } : never) : never);
type StartOf<C> = StatesOf<C> extends { start: infer S } ? S : Empty;
type StartEvents<C> = keyof OnOf<StartOf<C>> & string;
// The events some state takes: what a row is sent. A start-only one (CREATE) is for create.
type RowEvents<C> = { [S in Exclude<keyof StatesOf<C>, "start">]: keyof OnOf<StatesOf<C>[S]> & string }[Exclude<keyof StatesOf<C>, "start">];
type ForRow<E, C> = Extract<E, { type: RowEvents<C> }>;
type ForStart<E, C> = Extract<E, { type: StartEvents<C> }>;
type Groups<C> = RoleNames<C> | ("server" extends keyof EventsOf<C> ? "server" : never);
type GroupOf<C, E> = { [G in keyof EventsOf<C>]: E extends keyof EventsOf<C>[G] ? G : never }[keyof EventsOf<C>];
/** Who sent a link's event: `{ machine, id }`. Callers', the server's and timers' events have none. */
type LinkFrom<C, E> = E extends unknown ? ([GroupOf<C, E>] extends [RoleNames<C> | "server"] ? undefined : { machine: GroupOf<C, E>; id: string }) : never;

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
type NamesOf<C, Key extends string> = { [S in keyof StatesOf<C>]: { [E in keyof OnOf<StatesOf<C>[S]>]: Item<OnOf<StatesOf<C>[S]>[E]> extends infer T ? (T extends Record<Key, infer V> ? NameIn<Key, V> : never) : never }[keyof OnOf<StatesOf<C>[S]>] }[keyof StatesOf<C>] & string;

type FromOf<U> = U extends { from: infer F } ? F : never;
type EventOf<U> = U extends { event: infer E } ? E : never;
type ToOf<U> = U extends { from: infer F; to: infer T } ? (T extends Stay ? F : T) : never;
type IdArg<C, F> = F extends "start" ? undefined : GenericId<TableOf<C>>;
type RowArg<DM extends DM0, C, F> = F extends "start" ? FieldsOf<DM, C> : DocOf<DM, C>;
type StateArg<DM extends DM0, C, F> = F extends "start" ? undefined : Member<DM, C, F>;
// Frozen at runtime, and read-only here: `state.n++` would hide the change from the step.
type StepArgs<DM extends DM0, C, U> = {
  /** A start transition runs before its row exists, so it has no ID. */
  id: IdArg<C, FromOf<U>>;
  /** The row, or for a start transition the fields it's created with. */
  row: Readonly<RowArg<DM, C, FromOf<U>>>;
  /** Narrowed to the states this runs in: `state.building` while building. */
  state: Readonly<StateArg<DM, C, FromOf<U>>>;
  /** Narrowed to the events this runs on. */
  event: Readonly<Extract<AnyEvent<C>, { type: EventOf<U> }>>;
  /** The machine and row that sent it, for a link's event. */
  from: LinkFrom<C, EventOf<U>>;
};

type AnyMachine = { readonly name: string; readonly "~types": { rules: unknown; table: string; fields: unknown } };
type RulesOf<M> = M extends { "~types": { rules: infer R } } ? R : never;
type Declared<U> = U extends { creates: infer Cr } ? Cr : never;
type MachineOf<R> = R extends { machine: infer N } ? N : never;
type EventIn<R> = R extends { event: infer E } ? E : never;
/** An effect's `create`: a row of a machine its transition `creates`, born by the start event it declares. */
type CreateFn<C, U> = <M extends AnyMachine & { name: MachineOf<Declared<U>> }>(
  machine: M,
  fields: M["~types"]["fields"],
  event: Extract<EventFrom<RulesOf<M>, NameOf<C>>, { type: EventIn<Extract<Declared<U>, { machine: M["name"] }>> & StartEvents<RulesOf<M>> }>,
) => Promise<GenericId<M["~types"]["table"]>>;

/** What guards and callers get: reads, and who's asking. */
type GuardCtx<DM extends DM0> = { db: GenericDatabaseReader<DM>; auth: Auth };
/** A role's check. `id` is undefined on create, where `row` is the fields the row would have. */
type CallerFn<DM extends DM0, C> = (ctx: GuardCtx<DM>, args: { id: GenericId<TableOf<C>> | undefined; row: Readonly<FieldsOf<DM, C>> }) => boolean | Promise<boolean>;
type GuardFn<DM extends DM0, C, N> = (ctx: GuardCtx<DM>, args: StepArgs<DM, C, Uses<C, "guard", N>>) => boolean | Promise<boolean>;
type KeysOf<U> = U extends unknown ? keyof U : never;
/** `M` with the fields `F` optional. */
type Loosen<M, F> = [F & keyof M] extends [never] ? M : Expand<Omit<M, F & keyof M> & Partial<Pick<M, F & keyof M>>>;
/**
 * A state as an effect returns it. Another state's fields are refused, from a
 * spread too: `{ ...state, kind: "queued" }`. A deadline the library owns
 * may be left out, as whatever is there is replaced.
 */
type Exact<DM extends DM0, C, K> = K extends unknown
  ? Loosen<Member<DM, C, K>, OwnedAt<C, K>> & { [F in Exclude<KeysOf<StateOf<DM, C>>, keyof Member<DM, C, K>> & string]?: `${F} is another state's data, not ${K & string}'s` }
  : never;
type EffectFn<DM extends DM0, C, N> = (
  ctx: AppCtx<DM>,
  args: StepArgs<DM, C, Uses<C, "effect", N>> & { to: ToOf<Uses<C, "effect", N>>; create: CreateFn<C, Uses<C, "effect", N>> },
) => Promise<Exact<DM, C, ToOf<Uses<C, "effect", N>>>>;
/** Run once the outermost step (and its links) succeed: `row` is the row now, `state` the state it left (undefined on start) and `next` the one it entered. */
type JobArgs<DM extends DM0, C, U> = {
  id: GenericId<TableOf<C>>;
  row: Readonly<DocOf<DM, C>>;
  state: Readonly<StateArg<DM, C, FromOf<U>>>;
  next: Readonly<Member<DM, C, ToOf<U>>>;
  event: Readonly<Extract<AnyEvent<C>, { type: EventOf<U> }>>;
  from: LinkFrom<C, EventOf<U>>;
};
type JobFn<DM extends DM0, C, N> = (ctx: JobCtx<DM>, args: JobArgs<DM, C, Uses<C, "job", N>>) => void | Promise<void>;
/** Run once the step is saved, for each link: `row` is the row now, `state` the state it left and `next` the one it entered. */
type LinkArgs<DM extends DM0, C, U> = {
  db: GenericDatabaseReader<DM>;
  id: GenericId<TableOf<C>>;
  row: Readonly<DocOf<DM, C>>;
  state: Readonly<StateArg<DM, C, FromOf<U>>>;
  next: Readonly<Member<DM, C, ToOf<U>>>;
  event: Readonly<Extract<AnyEvent<C>, { type: EventOf<U> }>>;
};
/** The rows to tell: an ID of the receiver's table, or a list of them (`[]` for none). Anything else is LINK_TARGET. */
type Targets<DM extends DM0> = GenericId<TableNamesInDataModel<DM>> | readonly GenericId<TableNamesInDataModel<DM>>[];
type LinkFn<DM extends DM0, C, N> = (args: LinkArgs<DM, C, Uses<C, "sends", N>>) => Targets<DM> | Promise<Targets<DM>>;
type Needs<Names, T> = [Names] extends [never] ? { [K in keyof T]?: Empty } : T;
type Implementation<DM extends DM0, C> = Needs<RoleNames<C>, { callers: { [R in RoleNames<C>]: CallerFn<DM, C> } }> &
  Needs<GuardNames<C>, { guards: { [N in GuardNames<C>]: GuardFn<DM, C, N> } }> &
  Needs<NamesOf<C, "effect">, { effects: { [N in NamesOf<C, "effect">]: EffectFn<DM, C, N> } }> &
  Needs<NamesOf<C, "job">, { jobs: { [N in NamesOf<C, "job">]: JobFn<DM, C, N> } }> &
  Needs<NamesOf<C, "sends">, { links: { [N in NamesOf<C, "sends">]: LinkFn<DM, C, N> } }>;

// --------------------------------------------- Checking the rules' types

// `defineMachine` infers the rules as one literal type, C, then checks C
// against this mirror of itself. Where something's wrong the mirror holds a
// sentence, so the error lands on that property and reads as a reason.
type Fine<Problem> = [Problem] extends [never] ? unknown : Problem;
type First<Ps extends unknown[]> = Ps extends [infer H, ...infer R] ? ([H] extends [never] ? First<R> : H) : never;
type Each<X, Message extends string> = X extends string ? `${X}${Message}` : never;
// A string option's reason is an object: two string literals intersect to never.
type Is<X, Allowed, Problem extends string> = [X] extends [Allowed] ? unknown : { problem: Problem };
type RollsBack<S> = [Extract<Item<S>, { onRefused: "rollback" }>] extends [never] ? false : true;
// `Self` is the state the transition is in, or "start".
type TransitionCheck<DM extends DM0, C, T, Self, Timer> = Fine<
  First<
    [
      Each<Exclude<keyof T, keyof Transition>, " isn't a transition option">,
      T extends { to: Self } ? "leave `to` out to stay put. To restart a deadline, set its field" : never,
      T extends { to: infer To }
        ? To extends KindOf<DM, C>
          ? T extends { effect: string } ? never : HasData<DM, C, To> extends true ? `${To} has data, so entering it needs an effect that returns it` : never
          : `${To & string} isn't a state in the schema's union`
        : Self extends "start" ? "a start transition needs `to`: the state the row starts in" : never,
      T extends { guard: infer G } ? Each<Exclude<Item<G>, GuardNames<C>>, " isn't declared in guards"> : never,
      T extends { job: readonly [] } ? "an empty job list runs nothing: name a job, or leave `job` out" : never,
      T extends { job: infer J } ? ("" extends Item<J> ? "a job name can't be empty" : never) : never,
      [Self, T] extends ["start", { creates: unknown } | { sends: unknown }] ? "a start can't send or create: its row may be born inside its creator's step" : never,
      [Timer, T] extends [true, { sends: infer S }] ? (RollsBack<S> extends true ? 'a timer\'s links send with onRefused: "ignore"' : never) : never,
    ]
  >
>;
// A list maps through a type parameter, so a tuple stays a tuple.
type ListCheck<DM extends DM0, C, L extends readonly unknown[], Self, Timer> = { [I in keyof L]: TransitionCheck<DM, C, L[I], Self, Timer> };
type OnCheck<DM extends DM0, C, O, Timers extends string, Self> = {
  [E in keyof O]: E extends EventNames<C> | Timers
    ? O[E] extends infer L extends readonly unknown[]
      ? L extends readonly [] ? "an empty list takes the event and does nothing: give it a transition, or leave the event out" : ListCheck<DM, C, L, Self, E extends Timers ? true : false>
      : TransitionCheck<DM, C, O[E], Self, E extends Timers ? true : false>
    : `${E & string} isn't one of this machine's events, or a timer of this state`;
};
// `{} extends Pick<M, F>` holds for an optional field, so an `at` can't name one.
type RequiredNumbers<M> = { [F in keyof M]-?: Empty extends Pick<M, F> ? never : M[F] extends number ? F : never }[keyof M];
type StateCheck<DM extends DM0, C, K, R> = {
  timers?: {
    [T in keyof TimersOf<R>]: { at: TimersOf<R>[T] extends { at: infer F } ? Is<F, RequiredNumbers<Member<DM, C, K>>, "not a required number field of this state's data"> : unknown; after?: number };
  };
  on?: OnCheck<DM, C, OnOf<R>, keyof TimersOf<R> & string, K>;
};
type Validate<DM extends DM0, C> = {
  table: Is<TableOf<C>, TableNamesInDataModel<DM>, "not a table in the schema">;
  field?: Is<FieldOf<C>, StateFieldsOf<DM, TableOf<C>>, "not `state` or `<name>State` holding a union tagged with `kind`">;
  // `start`, every state in the union, and nothing else.
  states: {
    start: {
      on: OnCheck<DM, C, OnOf<StartOf<C>>, never, "start">;
      description?: { problem: "start isn't a state: describe its transitions instead" };
      timers?: "start takes no timers: there's no row yet to keep them on";
    };
  } & {
    [K in KindOf<DM, C>]: StateCheck<DM, C, K, K extends keyof StatesOf<C> ? StatesOf<C>[K] : Empty>;
  } & { [K in Exclude<keyof StatesOf<C>, KindOf<DM, C> | "start">]: "not a state in the schema's union" };
};

// ------------------------------------------------------ The write guard

type Refused<DM extends DM0, T, Advice extends string, Free extends string> = [StateFieldsOf<DM, T, Free>] extends [never] ? T : `${T & string} rows hold a machine's state: ${Advice}`;
/**
 * `ctx.db` for app mutations and effects: writing a machine's state, or
 * deleting its row, is a compile error and a runtime one. `Free`: the
 * catalog's `notMachines`, which the app writes like any other field.
 */
type GuardedDb<DM extends DM0, Free extends string = never> = Omit<GenericDatabaseWriter<DM>, "insert" | "patch" | "replace" | "delete"> & {
  insert<T extends TableNamesInDataModel<DM>>(
    table: Refused<DM, T, "create them with the machine's create()", Free>,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<GenericId<T>>;
  patch<T extends TableNamesInDataModel<DM>>(
    table: T,
    id: GenericId<T>,
    value: Partial<Omit<DocumentByName<DM, T>, "_id" | "_creationTime" | StateFieldsOf<DM, T, Free>>> & {
      [K in StateFieldsOf<DM, T, Free>]?: `${K} belongs to a machine: send it an event`;
    },
  ): Promise<void>;
  replace<T extends TableNamesInDataModel<DM>>(
    table: Refused<DM, T, "patch the app's fields instead", Free>,
    id: GenericId<T>,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<void>;
  delete<T extends TableNamesInDataModel<DM>>(
    table: Refused<DM, T, "send them to a final state (a deletion is a transition), or purge() them from internal code", Free>,
    id: GenericId<T>,
  ): Promise<void>;
};
/**
 * The ctx effects get, and a type for helpers that handlers and effects both
 * call: the guarded db, and no runMutation or runQuery, whose nested function
 * would run outside the step and could step its row under it.
 */
export type AppCtx<DM extends DM0, Free extends string = never> = Omit<GenericMutationCtx<DM>, "db" | "runMutation" | "runQuery"> & { db: GuardedDb<DM, Free> };
/**
 * The ctx a transition's `job` gets once the outer step (and its links)
 * succeed: the guarded db (cannot write a machine's state), plus `runMutation`
 * and `runQuery` so it can call Convex components (Workpool, Workflow, Resend).
 */
export type JobCtx<DM extends DM0, Free extends string = never> = Omit<GenericMutationCtx<DM>, "db"> & { db: GuardedDb<DM, Free> };

// ---------------------------------------------------------- The machine

type StepCtx<DM extends DM0> = Omit<AppCtx<DM>, "db"> & { db: object };
type ReadCtx<DM extends DM0> = Omit<GenericQueryCtx<DM>, "db"> & { db: object };
/** A query's or mutation's ctx: reading history calls the component. */
type HistoryCtx = { runQuery: GenericQueryCtx<DM0>["runQuery"] };
type TypeOf<E> = E extends { type: infer T extends string } ? T : never;
type Rejected = { status: "rejected"; code: "NOT_ALLOWED" | "NOT_ACCEPTED" | "GUARD_BLOCKED"; reasons: string[] };
/** `created`: the rows the step's effect created, by table. */
export type SendResult<K extends string = string, Made = Record<string, string[]>> = { from: K; to: K; created: Made };
export type CreateResult<K extends string = string, Id = string> = { id: Id; from: "start"; to: K };
/** What `trySend` and `tryCreate` return: a step's result, or a refusal. */
export type TrySendResult<K extends string = string, Made = Record<string, string[]>> = ({ status: "done" } & SendResult<K, Made>) | Rejected;
export type TryCreateResult<K extends string = string, Id = string> = ({ status: "done" } & CreateResult<K, Id>) | Rejected;
/** `to`: where it goes if allowed (null: stays put). "needs_input": its payload has required fields, and none was given to try. */
type NextStep<E extends string = string, K extends string = string> = { event: E; to: K | null; allowed: boolean | "needs_input"; code?: Rejected["code"]; reasons: string[] };
/** The events this caller's roles may send, and the pending timers. */
export type Inspection<E extends string = string, K extends string = string> = { kind: K; events: NextStep<E, K>[]; timers: { event: string; dueAt: number }[] };
/**
 * One event the rules have from a row's state, as `survey` decides it. `from`
 * is who sends it: a role, "server", "timer", or a machine's name. "needs_sender":
 * a link's event with a guard, which depends on the row that sends it, and
 * none was given to try. `guards`: the ones it ran, in order, up to the first
 * that failed in each transition tried. `via`: the sender row it was decided for.
 */
export type SurveyedEvent<K extends string = string> = {
  event: string;
  from: string;
  to: K | null;
  allowed: boolean | "needs_input" | "needs_sender";
  code?: Rejected["code"];
  reasons: string[];
  guards: { guard: string; passed: boolean }[];
  fields: string[];
  via?: string;
};
/** Every event the row's state takes, whoever sends it, with the state itself and its pending timers. */
export type Survey<K extends string = string> = { kind: K; state: { kind: K } & Record<string, unknown>; events: SurveyedEvent<K>[]; timers: { event: string; dueAt: number }[] };
/** Events to try with their payloads, and rows that might send its links' events (`{ machine, id }`). */
export type SurveyOptions = { events?: ({ type: string } & Record<string, unknown>)[]; senders?: { machine: string; id: string }[] };
/** Options for `purge` and `purgeMany`. `force` deletes non-final rows; `dropHistory` deletes up to `limit` (default 500) history and failing-timer rows per call instead of recording `"purged"` facts. */
export type PurgeOptions = { force?: boolean; dropHistory?: boolean; limit?: number };

export type Machine<DM extends DM0, C> = {
  readonly name: NameOf<C>;
  readonly table: TableOf<C>;
  readonly field: FieldOf<C>;
  /** The rules as data, frozen: what the diagrams draw, and what the runtime runs. */
  readonly manifest: Manifest;
  /** Validators for an endpoint's args: each role's events, and the server's, that a row takes. Start-only ones aren't here. */
  readonly events: { [G in Groups<C> as [ForRow<EventFrom<C, G>, C>] extends [never] ? never : G]: Validator<ForRow<EventFrom<C, G>, C>, "required", string> };
  /** The same for the events a row is born by: each group's start events. */
  readonly startEvents: { [G in Groups<C> as [ForStart<EventFrom<C, G>, C>] extends [never] ? never : G]: Validator<ForStart<EventFrom<C, G>, C>, "required", string> };
  /** Validators for an endpoint's `returns`: what create, send, tryCreate, trySend and inspect return. */
  readonly results: {
    create: Validator<CreateResult<KindOf<DM, C>, GenericId<TableOf<C>>>, "required", string>;
    send: Validator<SendResult<KindOf<DM, C>, Created<DM>>, "required", string>;
    tryCreate: Validator<TryCreateResult<KindOf<DM, C>, GenericId<TableOf<C>>>, "required", string>;
    trySend: Validator<TrySendResult<KindOf<DM, C>, Created<DM>>, "required", string>;
    inspect: Validator<Inspection<TypeOf<ForRow<RoleEvent<C>, C>>, KindOf<DM, C>> | null, "required", string>;
  };
  /** A row born by a start event: a role's, after its check, or with the internal ctx a `server` one. Refusals throw ConvexError({ code, message, reasons }). */
  create<X extends StepCtx<DM>>(ctx: X, fields: FieldsOf<DM, C>, event: ForStart<CallerEvent<C, X>, C>): Promise<CreateResult<KindOf<DM, C>, GenericId<TableOf<C>>>>;
  /** Like `create`, returning `{ status: "done", ... } | { status: "rejected", ... }` instead of throwing on refusal. */
  tryCreate<X extends StepCtx<DM>>(ctx: X, fields: FieldsOf<DM, C>, event: ForStart<CallerEvent<C, X>, C>): Promise<TryCreateResult<KindOf<DM, C>, GenericId<TableOf<C>>>>;
  /**
   * A role's event, after the role's check, or with the internal ctx a
   * `server` event. A refusal throws ConvexError({ code, message, reasons })
   * before anything is written, rolling back the mutation unless caught. An
   * error thrown once the step has begun writing (its effect ran) fails the
   * whole mutation in the app's builders, even if the handler catches it, so a
   * half-done step never commits. One thrown before anything was written
   * (NOT_ALLOWED, NOT_ACCEPTED, GUARD_BLOCKED, NOT_FOUND, INVALID_EVENT,
   * INTERNAL_ONLY, UNKNOWN_STATE, CONCURRENT_SEND, WRAPPED_DB) is an ordinary
   * error, safe to catch.
   */
  send<X extends StepCtx<DM>>(ctx: X, id: GenericId<TableOf<C>>, event: ForRow<CallerEvent<C, X>, C>): Promise<SendResult<KindOf<DM, C>, Created<DM>>>;
  /** Like `send`, returning `{ status: "done", ... } | { status: "rejected", ... }` instead of throwing on refusal. */
  trySend<X extends StepCtx<DM>>(ctx: X, id: GenericId<TableOf<C>>, event: ForRow<CallerEvent<C, X>, C>): Promise<TrySendResult<KindOf<DM, C>, Created<DM>>>;
  /** What this caller's events would do now, and why not. Null if the row is gone, or none of the caller's roles pass. Pass events to try ones with a payload. */
  inspect(ctx: ReadCtx<DM>, id: GenericId<TableOf<C>>, events?: ForRow<RoleEvent<C>, C>[]): Promise<Inspection<TypeOf<ForRow<RoleEvent<C>, C>>, KindOf<DM, C>> | null>;
  /**
   * Internal code only, a query's too: an operator's inspect. Every event the
   * rules have from the row's state (a role's, the server's, a timer's,
   * another machine's), each decided by the code `send` runs, past the
   * caller's role check. Null if the row is gone. It doesn't write.
   */
  survey(ctx: ReadCtx<DM> & InternalCtx, id: GenericId<TableOf<C>>, options?: SurveyOptions): Promise<Survey<KindOf<DM, C>> | null>;
  /** Internal code only: deletes a row whose machines are all in final states (or any, with `force`), recording a `"purged"` fact or, with `dropHistory`, deleting up to `limit` (default 500) history and failing-timer rows across all machines on its table per call. When `more` is true, the row is kept until a follow-up call finishes draining its history. A deadline goes with its row. */
  purge(ctx: StepCtx<DM> & InternalCtx, id: GenericId<TableOf<C>>, options?: PurgeOptions): Promise<{ deleted: boolean; more: boolean }>;
  /** Internal code only: deletes multiple rows on this table in one transaction. Deduplicates IDs, skips missing rows, validates finality across all existing rows before writing, and either drops up to `limit` (default 500) scoped history & failing-timer rows per call (`dropHistory`, keeping rows until `more` is false) or records `"purged"` facts in one batched component call. */
  purgeMany(ctx: StepCtx<DM> & InternalCtx, ids: readonly GenericId<TableOf<C>>[], options?: PurgeOptions): Promise<{ deleted: number; more: boolean }>;
  /** The row's history, oldest first unless `order` is "desc". Empty for a machine with `history: false`. */
  listHistory(ctx: HistoryCtx, id: GenericId<TableOf<C>>, options: { paginationOpts: PaginationOptions; order?: "asc" | "desc" }): Promise<PaginationResult<HistoryEntry>>;
  readonly "~types": { rules: C; table: TableOf<C>; fields: FieldsOf<DM, C>; state: StateOf<DM, C>; kind: KindOf<DM, C> };
};

/** Read straight off the rules and the schema's validator, then frozen: the diagrams draw it, and the runtime runs it. */
export type Manifest = {
  name: string;
  description?: string; // what it's for. Each `description` is the rules' own, and left out where they have none
  table: string;
  field: string;
  history: boolean;
  /** `data`: the state's own fields by name (`?` when optional). `fields`: the same with each one's type, as the viewer shows it. */
  states: { kind: string; description?: string; data: string[]; fields?: { name: string; type: string; optional: boolean }[]; final: boolean; timers: { event: string; after?: number; at?: string; description?: string }[] }[];
  /** `from`: a role, "server", or a machine. `fields`: its payload's names, "name?" if optional. `payload`: the same with each one's type, as the viewer shows it. */
  events: { type: string; from: string; fields: string[]; payload?: { name: string; type: string; optional: boolean }[] }[];
  callers: Record<string, string>;
  guards: Record<string, string>;
  transitions: {
    from: string; // a state, or "start"
    event: string;
    to: string | null; // null: stays put
    guards: string[];
    effect?: string;
    jobs?: string[];
    sends: { machine: string; event: string; onRefused: "rollback" | "ignore" }[];
    creates: CreateRule[];
    order?: { index: number; of: number }; // its place in a list, which is tried in order (from 1)
    description?: string;
  }[];
};

// What a client may see: a code, and a sentence with no state's data and no other row's ID.
type ErrorCode = "NOT_FOUND" | "INVALID_EVENT" | "INTERNAL_ONLY" | "UNKNOWN_STATE" | "WRONG_STATE" | "NOT_FINAL" | "CONCURRENT_SEND"
  | "UNDECLARED_CREATE" | "LINK_REFUSED" | "LINK_TARGET" | "LINK_DEPTH" | "LINK_BUDGET" | "STATE_WRITE_OUTSIDE_MACHINE" | "WRAPPED_DB" | "TIMER_REFUSED" | "STILL_DUE"; // prettier-ignore
function fail(code: ErrorCode, message: string): never {
  throw new ConvexError({ code, message });
}
function throwRefused(refusal: Rejected): never {
  throw new ConvexError({ code: refusal.code, message: refusal.reasons.join(" "), reasons: refusal.reasons });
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
type Item0 = Manifest["transitions"][number];
// Convex nests calls 8 deep. The deepest here is the 7th: under the loop's delivery (loop, deliverDueTimers, deliverEvent), the 4th
// hop's deliverEvent records its history. Nothing under the loop pings. A caller's 4th hop pings at the 6th.
const MAX_LINK_DEPTH = 4;
const LINK_BUDGET = 100;

const list = <T>(value: T | readonly T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? [...value] : [value as T]);
const same = (a: unknown, b: unknown) => compareValues(a as Value, b as Value) === 0;
// A `JSON.stringify` replacer, so two payloads that list their fields in another order read the same.
const sortedKeys = (_: string, value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort()) : value);
const tablesOf = (schema: AnySchema) => schema.tables as Record<string, { validator: AnyValidator }>;
/** A table's indexes, as its TableDefinition lists them: each name and its fields. */
const indexesOf = (schema: AnySchema, table: string): { indexDescriptor: string; fields: string[] }[] =>
  (tablesOf(schema)[table] as unknown as { " indexes"?(): { indexDescriptor: string; fields: string[] }[] } | undefined)?.[" indexes"]?.() ?? [];
// The code a ConvexError carries, across a sub-transaction too. LINK_REFUSED is a refusal from below, which `ignore` isolates.
const codeOf = (error: unknown) => (error instanceof ConvexError ? (error.data as Loose)?.code : undefined);
const refused = (error: unknown) => codeOf(error) === "LINK_REFUSED";

// The library writes through the raw db. A guarded db maps to its raw one
// here, where nothing outside this module can reach it.
const rawOf = new WeakMap<object, Db>();
const raw = (ctx: { db: unknown }): Db => rawOf.get(ctx.db as object) ?? (ctx.db as Db);
// The catalog's builders mark their ctx with this key, which `{ ...ctx }` copies. A marked ctx whose db isn't
// in `rawOf` had its db replaced by an app's wrapper, so `raw` would return that wrapper over `guardDb`, which
// refuses the library's own state writes. `exclusive` calls this before anything writes.
const GUARDED = Symbol("guarded");
function unwrapped(ctx: { db: unknown }) {
  if (GUARDED in ctx && !rawOf.has(ctx.db as object))
    fail("WRAPPED_DB", "ctx.db was replaced after the catalog's builder made it (triggers, row-level security), so a machine can't write its state. Wrap the builders you pass to defineMachines instead.");
}
const reader = (db: Db) =>
  ({ get: db.get.bind(db), query: db.query.bind(db), normalizeId: db.normalizeId.bind(db), system: db.system }) as unknown as GenericDatabaseReader<DM0>;
const guardCtx = (ctx: { db: unknown; auth: unknown }) => ({ db: reader(raw(ctx)), auth: ctx.auth });

// Callers, guards, effects and links get frozen copies of the row, the state
// and the event, so `state.n++` throws instead of changing the snapshot the
// step compares its result with.
function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !(value instanceof ArrayBuffer) && !Object.isFrozen(value)) for (const item of Object.values(Object.freeze(value))) frozen(item);
  return value;
}
const snapshot = <T>(value: T): T => frozen(jsonToConvex(convexToJson(value as Value)) as T);

// One step at a time per transaction: two sends at once would both read the
// row before either wrote it. Taken before the first await, released when
// the step and its links are done. And a step that throws once it has begun
// writing is remembered, so the app's builders fail the mutation even if the
// handler caught the error: its half-done writes never commit. The first
// failure is kept, unless it was a refusal and a bug came after it: a
// refusal can't hide a bug.
const busy = new WeakSet<object>();
const failures = new WeakMap<object, unknown>();
const remember = (db: object, error: unknown) => {
  if (!failures.has(db) || (refused(failures.get(db)) && !refused(error))) failures.set(db, error);
};
// One transition's deferred background jobs, serializable as a Convex Value so an
// `ignore` link sub-transaction can hand its committed jobs back to the caller.
// `next` is omitted when identical to `state` (stay-put with no data change).
type QueuedJobs = { machine: string; jobs: string[]; id: string; state?: State; next?: State; event: Event; from?: { machine: string; id: string } };
// What a call shares with the links, creates and jobs it runs: the link budget left, whether it has begun writing, and its deferred jobs.
type Run = { budget: number; wrote: boolean; jobs: QueuedJobs[] };
async function exclusive<T>(ctx: { db: unknown }, go: (run: Run) => Promise<T>, budget = LINK_BUDGET): Promise<T> {
  unwrapped(ctx);
  const db = raw(ctx);
  if (busy.has(db)) fail("CONCURRENT_SEND", "A machine step is already running on this ctx. Await each send in turn, and tell other machines from a transition's `sends`.");
  busy.add(db);
  const run: Run = { budget, wrote: false, jobs: [] };
  try {
    return await go(run);
  } catch (error) {
    if (run.wrote) remember(db, error);
    throw error;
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

/** Each table's state fields: `state` or `<name>State`, holding a union tagged with `kind`. Those in `except` ("table.field") are left out. */
function stateFields(schema: AnySchema, except: ReadonlySet<string> = new Set()): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [table, { validator }] of Object.entries(tablesOf(schema))) {
    const fields = Object.entries(validator.fields ?? {})
      .filter(([name, field]) => (name === "state" || name.endsWith("State")) && stateUnion(field) && !except.has(`${table}.${name}`))
      .map(([name]) => name);
    if (fields.length) found.set(table, fields);
  }
  return found;
}

function guardDb(db: Db, owned: Map<string, string[]>): Db {
  const refuse = (what: string, advice: string): never => fail("STATE_WRITE_OUTSIDE_MACHINE", `${what}. ${advice}`);
  // The table a write names, or for the older form, `patch(id, value)`, the one its ID is of.
  const tableOf = (args: unknown[], withValue: boolean) =>
    args.length >= (withValue ? 3 : 2) ? (args[0] as string) : [...owned.keys()].find((table) => db.normalizeId(table as never, args[0] as string) !== null);
  // A whole-row write to a machine's table.
  const check = (table: string | undefined, advice: string) => {
    if (table && owned.has(table)) refuse(`${owned.get(table)!.map((field) => `${table}.${field}`).join(", ")} belongs to a machine`, advice);
  };
  const write = (method: "patch" | "replace" | "delete", args: unknown[]) => (db[method] as (...rest: unknown[]) => Promise<void>)(...args);
  const guarded = {
    ...reader(db),
    insert: async (table: string, value: Loose) => (check(table, "Create the row with its machine's create()."), await db.insert(table as never, value as never)),
    async patch(...args: unknown[]) {
      const table = tableOf(args, true);
      const written = table ? (owned.get(table) ?? []).filter((field) => field in ((args.length >= 3 ? args[2] : args[1]) as Loose)) : [];
      if (written.length) refuse(`${written.map((field) => `${table}.${field}`).join(", ")} belongs to a machine`, "Send the machine an event instead.");
      return await write("patch", args);
    },
    replace: async (...args: unknown[]) => (check(tableOf(args, true), "Patch the app's own fields instead."), await write("replace", args)),
    delete: async (...args: unknown[]) => (check(tableOf(args, false), "Send it to a final state (a deletion is a transition), or purge() it from internal code."), await write("delete", args)),
  } as unknown as Db;
  rawOf.set(guarded, db);
  return guarded;
}

/** The args of the app's one delivery mutation: a timer's event at its deadline, from the loop, or an `ignore` link's in a sub-transaction. */
export const deliverEventArgs = {
  ...{ machine: v.string(), id: v.string(), event: v.string() },
  dueAt: v.optional(v.number()), // a timer's: the deadline it's delivered for
  state: v.optional(v.string()), // a timer's: the state it's due in
  // A link's sender, and its step's limits. `loop`: the sender is under the loop's delivery, so this branch never pings.
  link: v.optional(v.object({ machine: v.string(), id: v.string(), depth: v.number(), budget: v.number(), loop: v.optional(v.boolean()) })),
};
type DeliveryArgs = ObjectType<typeof deliverEventArgs>;
type Delivered = { status: "done" | "rejected" | "skipped"; reasons: string[]; budget: number; jobs?: QueuedJobs[] };
type DeliveryRef = FunctionReference<"mutation", "internal", DeliveryArgs, Delivered>;

// ------------------------------------------------------ Deadline timers

// A timer is a deadline field in its state, and nothing else is kept: no job
// per row, nothing to cancel. One Batch Worker loop, the component's own
// child, finds the rows whose deadline has passed, through an index on the
// app's table, and delivers each its event in a sub-transaction of its own. A
// delivery that throws is recorded in the component and tried again later,
// while the row stays overdue in its state.

/** The name the catalog's deadline loop has in the component's Batch Worker. */
export { TIMER_WORKER };
// The longest the loop sleeps in one go: a deadline further out, or a nonsense one, only wakes it to sleep again.
const MAX_SLEEP_MS = 7 * 24 * 3_600_000;
// Rows one loop run delivers: each is a sub-transaction of the run, which shares its limits.
const BATCH = 25;
// Rows failing on one timer in one state before the loop stops scanning it, until `retryFailingTimers`.
const FAILING_CAP = 50;
const FAILING_PAGE = 1_000;
/** How the deadline loop paces itself, for an app's tests and dashboards. */
export const timerLimits = { batch: BATCH, failingCap: FAILING_CAP, maxSleepMs: MAX_SLEEP_MS } as const;

// `state`: the state the deadline is in, as one event can be a timer in two states.
const timerItem = v.object({ machine: v.string(), id: v.string(), state: v.string(), event: v.string(), dueAt: v.number(), failed: v.optional(v.boolean()) });
const timerKey = v.object({ machine: v.string(), subject: v.string(), state: v.string(), event: v.string() });
// `stale`: failures whose row has left that deadline, which the run clears.
const timerValidators = defineBatchWorkerValidators({ batch: { items: v.array(timerItem), stale: v.array(timerKey) } });
// The loop's two functions, as `defineFunctions()` registers them.
const findDueTimersArgs = timerValidators.vQueryArgs;
const findDueTimersReturns = timerValidators.vQueryReturns;
const deliverDueTimersArgs = timerValidators.vMutationArgs;
const deliverDueTimersReturns = timerValidators.vMutationReturns;
type TimerWork = Infer<typeof findDueTimersReturns>;
type TimerBatch = Infer<typeof deliverDueTimersArgs>;
/** The app's two functions that run the loop, which read its tables. */
type TimerRefs = {
  work: FunctionReference<"query", "internal", Infer<typeof findDueTimersArgs>, TimerWork>; // internal.machines.findDueTimers
  run: FunctionReference<"mutation", "internal", TimerBatch, Infer<typeof deliverDueTimersReturns>>; // internal.machines.deliverDueTimers
};
/**
 * The catalog's `functions`: the three the library calls back in the app, as
 * `machines.defineFunctions()` registers them. `internal.machines`, from
 * convex/machines.ts. All three are required, so an app that left one out of
 * its exports gets a type error: `internal.machines` is a proxy, so nothing
 * can tell at load.
 */
type CatalogFunctions = { deliverEvent: DeliveryRef; findDueTimers: TimerRefs["work"]; deliverDueTimers: TimerRefs["run"] };
type ManifestState = Manifest["states"][number];
/** A state's pending deadlines: each `at` timer's field, while it holds a time. */
const deadlines = (state: ManifestState | undefined, data: Loose) =>
  (state?.timers ?? []).flatMap(({ event, at }) => (at !== undefined && typeof data[at] === "number" ? [{ event, dueAt: data[at] as number }] : []));

// Per transaction: whether it has pinged the worker (once is enough), or runs under the loop's delivery: the timer's
// own, or an `ignore` link's below it, marked by `link.loop`. Nothing there pings: the loop looks again after every
// deliverDueTimers, and its work query sees its own worker's committed writes, so it finds a deadline set anywhere under it.
const pinged = new WeakSet<object>();
const delivering = new WeakSet<object>();
// The app's two functions as handles, which the loop calls them by: made in the app's ctx, once per catalog in an isolate.
const handles = new WeakMap<TimerRefs, { work: string; run: string }>();
/** Every failing timer: the component's `failingTimers` a page at a time, so the loop skips rows past the first page too. */
async function listTimerFailures(ctx: { runQuery: GenericQueryCtx<DM0>["runQuery"] }, component: ComponentApi) {
  const rows = [];
  let cursor: string | null = null;
  for (;;) {
    const result: FunctionReturnType<ComponentApi["lib"]["failingTimers"]> = await ctx.runQuery(component.lib.failingTimers, { paginationOpts: { numItems: FAILING_PAGE, cursor } });
    rows.push(...result.page);
    if (result.isDone) return rows;
    cursor = result.continueCursor;
  }
}

async function pingWorker(ctx: AnyCtx, component: ComponentApi, refs: TimerRefs) {
  let made = handles.get(refs);
  if (!made) handles.set(refs, (made = { work: await createFunctionHandle(refs.work), run: await createFunctionHandle(refs.run) }));
  await ctx.runMutation(component.lib.pingTimers, made);
}
/**
 * After a step that set deadlines: a ping, as the loop may be asleep until a
 * later deadline, or fully asleep with none, and only learns of this one
 * from it. The first registers the worker. A ping while the loop runs only reads.
 */
async function wake(ctx: AnyCtx, catalog: Catalog, dues: number[]) {
  const db = raw(ctx);
  if (!catalog.timers || !catalog.component || !dues.length || delivering.has(db) || pinged.has(db)) return;
  pinged.add(db);
  await pingWorker(ctx, catalog.component, catalog.timers);
}
// What a delivery threw, for the failure record, as one line a person reads: a ConvexError's message, or an Error's
// without the "Uncaught Error: " a sub-transaction wraps it in (a TypeError keeps its name), or its stack.
function errorText(error: unknown) {
  const data = error instanceof ConvexError ? (error.data as Loose) : undefined;
  const text = typeof data?.message === "string" ? data.message : error instanceof Error ? error.message : String(error);
  return text.replace(/^Uncaught (Error: )?/, "").split("\n    at ")[0].trim().slice(0, 500);
}
// An index range, as the loop builds one on a table it only knows by name.
type Range = { eq(field: string, value: unknown): Range; gte(field: string, value: unknown): Range; lte(field: string, value: unknown): Range; gt(field: string, value: unknown): Range };

// Who sent an event: for the role check, history and `from`.
// An operator's send (the viewer's, when the app turns it on) goes past the role's check, and history says so: "operator as owner".
type By = { kind: "role"; role: string } | { kind: "server" } | { kind: "timer" } | { kind: "link"; machine: string; id: string } | { kind: "operator"; as: string };
const byText = (by: By) => (by.kind === "role" ? by.role : by.kind === "link" ? `${by.machine}:${by.id}` : by.kind === "operator" ? `operator as ${by.as}` : by.kind);
type Fact = { subject: string; kind: HistoryEntry["kind"]; event: string; from: string; to: string; by: By; reasons: string[] };
type Fn<R> = (...args: never[]) => R;
type LooseCode = {
  callers?: Record<string, Fn<boolean | Promise<boolean>>>;
  guards?: Record<string, Fn<boolean | Promise<boolean>>>;
  effects?: Record<string, Fn<Promise<State>>>;
  jobs?: Record<string, Fn<void | Promise<void>>>;
  links?: Record<string, Fn<unknown>>;
};
// A step's links share its run's limits: at most MAX_LINK_DEPTH deep, and LINK_BUDGET in all.
type Step = { id: string; depth: number; run: Run };
// A delivered link's depth or budget, held to the limit: below 0, or NaN, is 0, so no caller can lift the limits.
const within = (value: number, limit: number) => (value >= 0 ? Math.min(value, limit) : 0);
function hop(step: Step, from: string, to: string, toId: string): [By, Step] {
  if (step.depth + 1 > MAX_LINK_DEPTH) fail("LINK_DEPTH", `Links went ${MAX_LINK_DEPTH} deep at ${to}: are two machines telling each other forever?`);
  if (--step.run.budget < 0) fail("LINK_BUDGET", `One step sent more than ${LINK_BUDGET} links. Fan out to fewer rows, or schedule the rest.`);
  return [{ kind: "link", machine: from, id: step.id }, { id: toId, depth: step.depth + 1, run: step.run }];
}

// A machine's runtime, kept here rather than on the machine, so only the library reaches its code.
type Runtime = {
  name: string; table: string; field: string; rules: Rules; manifest: Manifest; catalog?: Catalog; // prettier-ignore
  apply(ctx: AnyCtx, id: string, event: Event, by: By, step: Step): Promise<TrySendResult>;
  admit(ctx: AnyCtx, fields: Loose, event: Event, by: By): Promise<Item0 | Rejected>;
  begin(ctx: AnyCtx, fields: Loose, event: Event, by: By, transition: Item0): Promise<State>;
  born(ctx: AnyCtx, id: string, state: State, event: Event, by: By, transition: Item0, shared: Run): Promise<void>;
  runJobs(ctx: AnyCtx, item: QueuedJobs): Promise<void>;
  record(ctx: AnyCtx, fact: Fact): Promise<void>;
  survey(ctx: AnyCtx, id: string, options?: SurveyOptions): Promise<Survey | null>;
  operator(event: Event): By;
};
const runtimes = new WeakMap<object, Runtime>();
function runtimeOf(machine: unknown): Runtime {
  const run = runtimes.get(machine as object);
  if (!run) throw new Error("That isn't a machine: pass what defineMachine returned.");
  return run;
}
type Catalog = { machines: Map<string, Runtime>; owned: Map<string, string[]>; deliverEvent?: DeliveryRef; component?: ComponentApi; timers?: TimerRefs };
function catalogOf(run: Runtime): Catalog {
  if (!run.catalog)
    throw new Error(`${run.name} isn't in a catalog: add it to defineMachines, or import convex/machines (or convex/functions) in this file so the catalog loads.`);
  return run.catalog;
}
const machinesOn = (run: Runtime) => [...catalogOf(run).machines.values()].filter((other) => other.table === run.table);

// A row is born by one event, which every machine on its table takes from
// the same sender, each picking its own start state. In phases: every start
// is decided, then every effect runs, then the row is inserted and every
// machine's history begins. A start sends nothing, so no step runs on a
// half-born row.
async function birth(ctx: AnyCtx, run: Runtime, fields: Loose, event: Event, by: By, shared: Run): Promise<TryCreateResult> {
  // Each machine's state is its start's to pick, even past the types. Every
  // other field is the app's, a state field on the catalog's `notMachines`
  // included: `create`'s types can't tell that one from another machine's,
  // so it comes in through a cast.
  const taken = machinesOn(run).map((machine) => machine.field).filter((field) => field in fields);
  if (taken.length) fail("STATE_WRITE_OUTSIDE_MACHINE", `${taken.map((field) => `${run.table}.${field}`).join(", ")} belongs to a machine: its start picks it.`);
  const starts = [];
  for (const machine of machinesOn(run)) {
    const transition = await machine.admit(ctx, fields, event, by);
    if ("status" in transition) return transition;
    starts.push({ machine, transition });
  }
  shared.wrote = true;
  const states: State[] = [];
  for (const { machine, transition } of starts) states.push(await machine.begin(ctx, fields, event, by, transition));
  const row = { ...fields, ...Object.fromEntries(starts.map(({ machine }, index) => [machine.field, states[index]])) };
  const id = (await raw(ctx).insert(run.table as never, row as never)) as string;
  for (const [index, { machine, transition }] of starts.entries()) await machine.born(ctx, id, states[index], event, by, transition, shared);
  return { status: "done", id, from: "start", to: states[starts.findIndex(({ machine }) => machine === run)].kind };
}

/** Runs every job queued by the step and its committed links, once at the outermost mutation (full ctx, guarded db). */
async function flushJobs(ctx: AnyCtx, catalog: Catalog, shared: Run) {
  for (const item of shared.jobs) await catalog.machines.get(item.machine)!.runJobs(ctx, item);
}

// A fixed sentence when it fails: the validator's own message quotes the value, which may be a stored one.
function checked(validator: AnyValidator, value: unknown, db: Db, code: ErrorCode, message: string) {
  try {
    validate(validator, value, { db: reader(db), throw: true });
  } catch (error) {
    if (error instanceof ValidationError) fail(code, message);
    throw error;
  }
}

/**
 * A machine on a table of `schema`. `rules` are data, which the diagrams and
 * checks read. The second argument is the code behind each name in them:
 * `callers`, `guards`, `effects`, and `links` (each link's rows).
 */
export function defineMachine<Schema extends AnySchema, const C extends Rules>(
  schema: Schema,
  rules: C & NoInfer<Validate<DataModelFromSchemaDefinition<Schema>, C>>,
  implementation: NoInfer<Implementation<DataModelFromSchemaDefinition<Schema>, C>>,
): Machine<DataModelFromSchemaDefinition<Schema>, C> {
  const { name, table } = rules as Rules;
  const field = rules.field ?? "state";
  const union = tablesOf(schema)[table]?.validator.fields?.[field];
  const members = stateUnion(union);
  if (!members) throw new Error(`defineMachine("${name}"): ${table}.${field} must be a required v.union of v.objects tagged with \`kind: v.literal(...)\`.`);
  const code = implementation as LooseCode;
  const manifest = frozen(buildManifest(rules, field, members));
  check(rules, union!, members, manifest, code);
  // The deadlines the library owns: each `at` timer with an `after`, by state.
  const ownedDeadlines = new Map(manifest.states.map((state) => [state.kind, state.timers.filter((timer) => timer.at !== undefined && timer.after !== undefined)]));

  const roles = Object.keys(rules.callers ?? {});
  const groupOf = new Map(manifest.events.map((event) => [event.type, event.from]));
  const on = new Map<string, Item0[]>();
  for (const item of manifest.transitions) on.set(`${item.from} ${item.event}`, [...(on.get(`${item.from} ${item.event}`) ?? []), item]);
  const candidates = (kind: string, type: string) => on.get(`${kind} ${type}`) ?? [];
  const startOnly = new Set(manifest.events.map(({ type }) => type).filter((type) => manifest.transitions.every((item) => item.event !== type || item.from === "start")));
  const validators = new Map(manifest.events.map(({ type, from }) => [type, v.object({ type: v.literal(type), ...rules.events[from][type] }) as AnyValidator]));
  const fromOf = (by: By) => (by.kind === "link" ? { machine: by.machine, id: by.id } : undefined);
  const rejected = (code: Rejected["code"], reasons: string[]): Rejected => ({ status: "rejected", code, reasons });

  // Who may send this event: a role (after its check), or the internal ctx for a `server` event.
  function sender(event: Event, ctx: object): By {
    const group = groupOf.get(event.type);
    if (group === undefined || (group !== "server" && !roles.includes(group))) fail("INVALID_EVENT", `${name} has no event ${event.type} that a caller can send.`);
    if (group !== "server") return { kind: "role", role: group };
    if (!isInternal(ctx)) fail("INTERNAL_ONLY", `${event.type} is a server event: send it from a function built with the app's internalMutation.`);
    return { kind: "server" };
  }
  // "EDIT isn't possible while building. It's possible from ready."
  function notAccepted(kind: string, type: string) {
    if (manifest.states.find((state) => state.kind === kind)?.final) return `${kind} is final. Nothing more can happen.`;
    const from = manifest.states.filter((state) => candidates(state.kind, type).length).map((state) => state.kind);
    return from.length ? `${type} isn't possible while ${kind}. It's possible from ${from.join(", ")}.` : `${type} isn't possible in ${name}.`;
  }
  // The row, with its state checked against its member of the union (a
  // migration, an import or a deploy with schema validation off can't hand a
  // guard half a state), as a frozen copy.
  async function loadRow(db: Db, id: string): Promise<Loose | null> {
    const normal = db.normalizeId(table as never, id);
    const row = normal && ((await db.get(normal)) as Loose | null);
    if (!row) return null;
    const state = row[field] as State | undefined;
    const member = members!.get(state?.kind as string);
    if (!member) fail("UNKNOWN_STATE", `A ${table} row's ${field} isn't one of ${name}'s states.`);
    checked(member, state, db, "UNKNOWN_STATE", `A ${table} row's ${field} isn't a valid ${state!.kind}.`);
    return snapshot(row);
  }
  function validEvent(event: Event, by: By, db: Db) {
    if (by.kind === "link" && groupOf.get(event.type) !== by.machine) fail("INVALID_EVENT", `${name} doesn't take ${event.type} from ${by.machine}.`);
    if (by.kind !== "timer") checked(validators.get(event.type)!, event, db, "INVALID_EVENT", `${event.type}'s payload isn't what ${name} declares for it.`);
  }
  // The role check: `send` and `create` run it before any guard, and `inspect` to pick the events it lists.
  async function allowed(ctx: AnyCtx, by: By, id: string | undefined, row: Loose) {
    if (by.kind !== "role" || (await code.callers![by.role](...([guardCtx(ctx), { id, row }] as never[])))) return null;
    return rejected("NOT_ALLOWED", [rules.callers![by.role]]);
  }
  /** No writes. Guards run in order and stop at the first that fails, so the reads are only what the path needed. */
  async function decide(ctx: AnyCtx, kind: string, args: Loose & { event: Event }, trace?: { guard: string; passed: boolean }[]): Promise<Item0 | Rejected> {
    const options = candidates(kind, args.event.type);
    if (!options.length) return rejected("NOT_ACCEPTED", [notAccepted(kind, args.event.type)]);
    const reasons = new Set<string>();
    for (const transition of options) {
      let blocked: string | undefined;
      for (const guard of transition.guards) {
        const passed = !!(await code.guards![guard](...([guardCtx(ctx), args] as never[])));
        trace?.push({ guard, passed });
        if (!passed) {
          blocked = guard;
          break;
        }
      }
      if (blocked === undefined) return transition;
      reasons.add(rules.guards![blocked]);
    }
    return rejected("GUARD_BLOCKED", [...reasons]);
  }

  // Runs the transition's effect, with a `create` for the rows it declares,
  // and checks it returned the whole state it goes to.
  async function effect(ctx: AnyCtx, transition: Item0, args: Loose & { state?: State; event: Event }, step: Step | null) {
    const to = transition.to ?? args.state!.kind;
    const created: Record<string, string[]> = {};
    const done = new Set<CreateRule>();
    let [creating, failed] = [false, false];
    const create = async (machine: unknown, fields: Loose, event: Event) => {
      const target = runtimeOf(machine);
      const rule = transition.creates.find((item) => item.machine === target.name && item.event === event.type);
      const first = !creating;
      creating = true;
      try {
        if (!rule || !step)
          fail("UNDECLARED_CREATE", `${name}'s ${args.event.type} step created a ${target.name} by ${event.type}, which its \`creates\` doesn't declare.`);
        if (!first) fail("CONCURRENT_SEND", `${name}'s effect created two rows at once. Await each create in turn.`);
        const result = await birth(ctx, target, fields, event, { kind: "link", machine: name, id: step.id }, step.run);
        if (result.status !== "done") fail("LINK_REFUSED", `${name} created a ${target.name}, and its start refused ${event.type}: ${result.reasons.join(" ")}`);
        done.add(rule);
        (created[target.table] ??= []).push(result.id);
        return result.id;
      } catch (error) {
        // The child may have written before it threw: the step fails, even if the effect catches this.
        remember(raw(ctx), error);
        failed = true;
        throw error;
      } finally {
        if (first) creating = false;
      }
    };
    const run = transition.effect ? code.effects![transition.effect] : undefined;
    // The guarded db, and no runMutation or runQuery: a nested function would run outside this step.
    const own = { ...ctx, db: guardDb(raw(ctx), catalogOf(runtime).owned), runMutation: undefined, runQuery: undefined };
    // A create that failed fails the step as its effect ends, caught or not, before anything is saved or sent,
    // with the worst failure remembered: a bug, not a refusal after or before it.
    let next: State;
    try {
      next = run ? await run(...([own, { ...args, to, create }] as never[])) : transition.to ? { kind: to } : args.state!;
    } catch (error) {
      throw failed ? failures.get(raw(ctx)) : error;
    }
    if (failed) throw failures.get(raw(ctx));
    // A deadline the library owns is set on entering the state and on its own timer's firing, so it repeats, and kept
    // while the state stays put, whatever the effect returned.
    const owned = ownedDeadlines.get(to) ?? [];
    if (owned.length && next?.kind === to) {
      const moved = args.state?.kind !== to;
      next = { ...next, ...Object.fromEntries(owned.map(({ event, at, after }) => [at!, moved || args.event.type === event ? Date.now() + after! : args.state![at!]])) };
    }
    // A deadline that isn't a finite time would never fire, and nothing would say why.
    for (const { event, at } of manifest.states.find((state) => state.kind === to)?.timers ?? [])
      if (next?.kind === to && typeof next[at!] === "number" && !Number.isFinite(next[at!]))
        fail("WRONG_STATE", `${name}'s ${to} is due to send ${event} at ${at}, which isn't a finite time.`);
    for (const rule of transition.creates)
      if (!done.has(rule)) fail("UNDECLARED_CREATE", `${name}'s ${args.event.type} step declares it creates a ${rule.machine}, and its effect didn't.`);
    if (next?.kind !== to) fail("WRONG_STATE", `${name}'s ${transition.effect} effect returned ${String(next?.kind)}, not the whole ${to} state.`);
    checked(members!.get(to)!, next, raw(ctx), "WRONG_STATE", `${name}'s ${transition.effect} effect returned a ${to} the schema refuses.`);
    // Frozen once: what's saved, compared, given to links and returned.
    return { next: frozen(next), created };
  }

  // After a step is saved: its links, so each receiver sees this row's new
  // state. The step's own resolver, LINK_TARGET and its link limits fail it
  // whatever the policy. "rollback" steps the receiver inline, and its
  // refusal throws. "ignore" steps it in a sub-transaction (the catalog's
  // delivery mutation, by ctx.runMutation): if it refuses, or a rollback link
  // below it is refused, its writes are undone, this step stands, and the
  // reason is recorded here. Anything else it throws fails this step.
  async function deliver(ctx: AnyCtx, id: string, before: State, next: State, transition: Item0, event: Event, by: By, step: Step) {
    const db = raw(ctx);
    const ignored: string[] = [];
    for (const send of transition.sends) {
      const target = catalogOf(runtime).machines.get(send.machine)!;
      // Read for each link, so it sees what an earlier one did to this row.
      const row = snapshot(await db.get(id as GenericId<string>));
      const found = await code.links![`${send.machine}.${send.event}`](...([{ db: reader(db), id, row, state: before, next, event }] as never[]));
      for (const targetId of Array.isArray(found) ? found : [found]) {
        if (typeof targetId !== "string" || !db.normalizeId(target.table as never, targetId))
          fail("LINK_TARGET", `${name}'s link ${send.machine}.${send.event} gave a row that isn't in ${target.table}: return its IDs ([] for none).`);
        const [linkBy, link] = hop(step, name, target.name, targetId);
        if (send.onRefused === "rollback") {
          const result = await target.apply(ctx, targetId, { type: send.event }, linkBy, link);
          if (result.status !== "done") fail("LINK_REFUSED", `${name}'s ${event.type} step sent ${send.event}, and the ${send.machine} refused it: ${result.reasons.join(" ")}`);
          continue;
        }
        const loop = delivering.has(db) ? { loop: true } : {};
        const args = { machine: send.machine, id: targetId, event: send.event, link: { machine: name, id, depth: link.depth, budget: step.run.budget, ...loop } };
        // A refusal below it comes back as LINK_REFUSED, with the budget its branch left.
        const result = await ctx.runMutation(catalogOf(runtime).deliverEvent!, args).catch((error: unknown) => {
          if (!refused(error)) throw error;
          const { message, budget } = (error as ConvexError<{ message: string; budget: number }>).data;
          return { status: "rejected" as const, reasons: [message], budget };
        });
        step.run.budget = result.budget;
        if (result.status === "done" && result.jobs?.length) step.run.jobs.push(...result.jobs);
        if (result.status === "rejected") ignored.push(`${send.machine} ${targetId} refused ${send.event}: ${result.reasons.join(" ")}`);
      }
    }
    if (ignored.length) await record(ctx, { subject: id, kind: "ignored", event: event.type, from: before.kind, to: next.kind, by, reasons: ignored });
  }
  // One fact, through the history component. With history off, nothing is
  // recorded, and a refusal nobody else would see goes to the logs.
  async function record(ctx: AnyCtx, { by, ...fact }: Fact) {
    if (!manifest.history) {
      if (fact.kind === "refused" || fact.kind === "ignored") console.log(`${name} ${fact.subject}: ${fact.kind} ${fact.event}. ${fact.reasons.join(" ")}`);
      return;
    }
    await ctx.runMutation(catalogOf(runtime).component!.lib.record, { facts: [{ machine: name, ...fact, by: byText(by) }] });
  }

  async function inspect(ctx: AnyCtx, id: string, given: Event[] = []): Promise<Inspection | null> {
    catalogOf(runtime);
    const db = raw(ctx);
    // What `send` would refuse, inspect refuses the same way.
    for (const event of given) validEvent(event, sender(event, {}), db);
    const row = await loadRow(db, id);
    if (!row) return null;
    const state = row[field] as State;
    const events: NextStep[] = [];
    let caller = false;
    for (const role of roles) {
      if (await allowed(ctx, { kind: "role", role }, id, row)) continue;
      caller = true;
      for (const [type, payload] of Object.entries(rules.events[role] ?? {})) {
        if (startOnly.has(type)) continue;
        const tried = given.find((item) => item.type === type);
        // A payload with required fields can't be guessed: the page supplies the event to try.
        const needsInput = !tried && candidates(state.kind, type).length && Object.values(payload).some((item) => item.isOptional === "required");
        const decision = needsInput ? null : await decide(ctx, state.kind, { id, row, state, event: snapshot(tried ?? { type }), from: undefined });
        if (!decision) events.push({ event: type, to: null, allowed: "needs_input", reasons: [] });
        else if ("status" in decision) events.push({ event: type, to: null, allowed: false, code: decision.code, reasons: decision.reasons });
        else events.push({ event: type, to: decision.to, allowed: true, reasons: [] });
      }
    }
    return caller ? { kind: state.kind, events, timers: pending(row) } : null;
  }

  // The operator's inspect: every event the state takes, whoever sends it,
  // through `decide`, as `send` would once past the caller's role check. A
  // link's event with a guard is decided for each row that might send it
  // (`senders`), as its guard reads `from`. No writes.
  async function survey(ctx: AnyCtx, id: string, { events: given = [], senders = [] }: SurveyOptions = {}): Promise<Survey | null> {
    catalogOf(runtime);
    const db = raw(ctx);
    for (const event of given) validEvent(event, operator(event), db);
    const row = await loadRow(db, id);
    if (!row) return null;
    const state = row[field] as State;
    const timed = new Set(manifest.states.find((item) => item.kind === state.kind)!.timers.map((timer) => timer.event));
    const events: SurveyedEvent[] = [];
    for (const type of new Set(manifest.transitions.filter((item) => item.from === state.kind).map((item) => item.event))) {
      const from = timed.has(type) ? "timer" : groupOf.get(type)!;
      const fields = manifest.events.find((event) => event.type === type)?.fields ?? [];
      const link = from !== "timer" && from !== "server" && !roles.includes(from);
      const tried = given.find((item) => item.type === type);
      const answer = (allowed: SurveyedEvent["allowed"], guards: SurveyedEvent["guards"] = [], rest: Partial<SurveyedEvent> = {}) =>
        events.push({ event: type, from, to: null, allowed, reasons: [], guards, fields, ...rest });
      const tryIt = async (sender?: { machine: string; id: string }) => {
        const trace: SurveyedEvent["guards"] = [];
        const decision = await decide(ctx, state.kind, { id, row, state, event: snapshot(tried ?? { type }), from: sender }, trace);
        const via = sender ? { via: sender.id } : {};
        return "status" in decision ? { ok: false, trace, rest: { code: decision.code, reasons: decision.reasons, ...via } } : { ok: true, trace, rest: { to: decision.to, ...via } };
      };
      // A payload with required fields can't be guessed, as in inspect.
      if (!tried && fields.some((name) => !name.endsWith("?"))) answer("needs_input");
      else if (link && candidates(state.kind, type).some((item) => item.guards.length)) {
        let last: Awaited<ReturnType<typeof tryIt>> | undefined;
        for (const sender of senders.filter((item) => item.machine === from)) if ((last = await tryIt(sender)).ok) break;
        if (last) answer(last.ok, last.trace, last.rest);
        else answer("needs_sender");
      } else {
        const decided = await tryIt();
        answer(decided.ok, decided.trace, decided.rest);
      }
    }
    return { kind: state.kind, state, events, timers: pending(row) };
  }
  // The row's pending timers: its state's deadlines.
  function pending(row: Loose) {
    const state = row[field] as State;
    return deadlines(manifest.states.find((item) => item.kind === state.kind), state);
  }
  // The deadlines a step set: all its new state's if it moved, or those that changed if it stayed.
  function setDeadlines(before: State | null, after: State) {
    const now = deadlines(manifest.states.find((item) => item.kind === after.kind), after);
    return now.filter(({ event, dueAt }) => before?.kind !== after.kind || deadlines(manifest.states.find((item) => item.kind === before.kind), before).find((old) => old.event === event)?.dueAt !== dueAt).map(({ dueAt }) => dueAt);
  }
  // Who an operator's send is recorded as: the role or the server the event belongs to. A machine's or a timer's event isn't an operator's to send.
  function operator(event: Event): By {
    const group = groupOf.get(event.type);
    if (group === undefined || (group !== "server" && !roles.includes(group))) fail("INVALID_EVENT", `${name} has no event ${event.type} that a caller or the server sends.`);
    return { kind: "operator", as: group };
  }

  // Each group's validator for the events a row takes, or for its start events. A group with none has no key.
  const groups = [...roles, ...(rules.events.server ? ["server"] : [])];
  const startEvents = new Set(manifest.transitions.filter((item) => item.from === "start").map((item) => item.event));
  const validatorsOf = (keep: (type: string) => boolean) =>
    Object.fromEntries(
      groups.flatMap((group) => {
        const events = manifest.events.filter((event) => event.from === group && keep(event.type)).map((event) => validators.get(event.type)!);
        return events.length ? [[group, events.length === 1 ? events[0] : v.union(...(events as never[]))]] : [];
      }),
    );
  // And for an endpoint's `returns`, built once the catalog says which tables this machine's creates are on.
  const kinds = v.union(...[...members.keys()].map((kind) => v.literal(kind)));
  const codes = v.union(v.literal("NOT_ALLOWED"), v.literal("NOT_ACCEPTED"), v.literal("GUARD_BLOCKED"));
  const refusal = v.object({ status: v.literal("rejected"), code: codes, reasons: v.array(v.string()) });
  const asked = roles.flatMap((role) => Object.keys(rules.events[role] ?? {})).filter((type) => !startOnly.has(type));
  let results: Loose | undefined;
  const resultsOf = () => {
    const made = new Set(manifest.transitions.flatMap((item) => item.creates.map((rule) => catalogOf(runtime).machines.get(rule.machine)!.table)));
    const created = v.object(Object.fromEntries([...made].map((other) => [other, v.optional(v.array(v.id(other)))])));
    const answer = v.object({
      ...{ event: v.union(...asked.map((type) => v.literal(type))), to: v.union(kinds, v.null()) },
      ...{ allowed: v.union(v.boolean(), v.literal("needs_input")), code: v.optional(codes), reasons: v.array(v.string()) },
    });
    const inspection = v.object({ kind: kinds, events: v.array(answer), timers: v.array(v.object({ event: v.string(), dueAt: v.number() })) });
    return {
      create: v.object({ id: v.id(table), from: v.literal("start"), to: kinds }),
      send: v.object({ from: kinds, to: kinds, created }),
      tryCreate: v.union(v.object({ status: v.literal("done"), id: v.id(table), from: v.literal("start"), to: kinds }), refusal),
      trySend: v.union(v.object({ status: v.literal("done"), from: kinds, to: kinds, created }), refusal),
      // Without a role, inspect is always null. With one, an object, its events empty if they're all start events.
      inspect: roles.length ? v.union(v.null(), inspection) : v.null(),
    };
  };

  function queueJobs(shared: Run, id: string, before: State | undefined, next: State, transition: Item0, event: Event, by: By) {
    if (!transition.jobs?.length) return;
    const from = fromOf(by);
    const cleanBefore = before ? snapshot(before) : undefined;
    const cleanNext = cleanBefore && same(next, cleanBefore) ? undefined : snapshot(next);
    shared.jobs.push({
      machine: name,
      jobs: [...transition.jobs],
      id,
      ...(cleanBefore ? { state: cleanBefore } : {}),
      ...(cleanNext ? { next: cleanNext } : {}),
      event: snapshot(event),
      ...(from ? { from } : {}),
    });
  }

  const runtime: Runtime = {
    ...{ name, table, field, rules, manifest, record, survey, operator },

    async apply(ctx: AnyCtx, id: string, event: Event, by: By, step: Step): Promise<TrySendResult> {
      const db = raw(ctx);
      validEvent(event, by, db);
      const row = await loadRow(db, id);
      if (!row && by.kind === "link") return rejected("NOT_ACCEPTED", [`No ${table} row with that ID.`]);
      if (!row) fail("NOT_FOUND", `No ${table} row with that ID.`);
      const state = row[field] as State;
      // What the step compares its result with: a copy no callback gets, as freezing can't stop one writing into an ArrayBuffer.
      const stored = snapshot(state);
      const refused = await allowed(ctx, by, id, row);
      if (refused) return refused;
      const args = { id, row, state, event: snapshot(event), from: fromOf(by) };
      const transition = await decide(ctx, state.kind, args);
      if ("status" in transition) return transition;
      step.run.wrote = true;
      const { next, created } = await effect(ctx, transition, args, step);
      // Staying put with nothing changed doesn't write the row, so nothing reading it re-runs.
      if (!same(next, stored)) await db.patch(id as GenericId<string>, { [field]: next } as never);
      await wake(ctx, catalogOf(runtime), setDeadlines(stored, next));
      await record(ctx, { subject: id, kind: "step", event: event.type, from: state.kind, to: next.kind, by, reasons: [] });
      queueJobs(step.run, id, stored, next, transition, args.event, by);
      await deliver(ctx, id, state, next, transition, args.event, by, step);
      // Where the row is now: a link back to it may have moved it on.
      const now = transition.sends.length ? (((await db.get(id as GenericId<string>)) as Loose)[field] as State) : next;
      return { status: "done", from: state.kind, to: now.kind, created };
    },

    async admit(ctx: AnyCtx, fields: Loose, event: Event, by: By) {
      validEvent(event, by, raw(ctx));
      const row = snapshot(fields);
      return (await allowed(ctx, by, undefined, row)) ?? (await decide(ctx, "start", { id: undefined, row, state: undefined, event: snapshot(event), from: fromOf(by) }));
    },
    begin: async (ctx: AnyCtx, fields: Loose, event: Event, by: By, transition: Item0) =>
      (await effect(ctx, transition, { id: undefined, row: snapshot(fields), state: undefined, event: snapshot(event), from: fromOf(by) }, null)).next,
    async born(ctx: AnyCtx, id: string, state: State, event: Event, by: By, transition: Item0, shared: Run) {
      await wake(ctx, catalogOf(runtime), setDeadlines(null, state));
      await record(ctx, { subject: id, kind: "step", event: event.type, from: "start", to: state.kind, by, reasons: [] });
      queueJobs(shared, id, undefined, state, transition, event, by);
    },
    async runJobs(ctx: AnyCtx, item: QueuedJobs) {
      const db = raw(ctx);
      const own = { ...ctx, db: guardDb(db, catalogOf(runtime).owned) };
      for (const jobName of item.jobs) {
        const doc = await db.get(item.id as GenericId<string>);
        if (!doc) fail("NOT_FOUND", `No ${table} row with that ID when running job ${jobName}.`);
        await code.jobs![jobName](
          ...([
            own,
            {
              id: item.id,
              row: snapshot(doc),
              state: item.state ? snapshot(item.state) : undefined,
              next: snapshot(item.next ?? item.state!),
              event: snapshot(item.event),
              from: item.from ? snapshot(item.from) : undefined,
            },
          ] as never[]),
        );
      }
    },
  };

  function checkLimit(limit: number | undefined) {
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) throw new Error("`limit` must be a finite number >= 1.");
  }

  async function purgeRows(ctx: AnyCtx, targets: { id: GenericId<string>; row: Loose }[], options: PurgeOptions, shared: Run): Promise<{ deleted: number; more: boolean }> {
    const db = raw(ctx);
    const catalog = catalogOf(runtime);
    const machines = machinesOn(runtime);
    const plans = targets.map(({ id, row }) => {
      // A state the rules don't know (renamed by a refactor) isn't refused.
      const busy = machines.filter((machine) => machine.manifest.states.some((state) => state.kind === (row[machine.field] as State)?.kind && !state.final));
      return { id, row, busy };
    });
    if (!options.force) {
      const firstBusy = plans.find((plan) => plan.busy.length);
      if (firstBusy) {
        const states = firstBusy.busy.map((machine) => `${machine.name} ${(firstBusy.row[machine.field] as State).kind}`).join(" and ");
        fail("NOT_FINAL", `The ${table} row is ${states}, not final: send it to a final state first, or force it.`);
      }
    }
    shared.wrote = true;
    if (options.dropHistory) {
      // One bounded component call per transaction: keep app rows until `more` is false so callers resume across transactions without hitting limits or orphaning component data.
      if (catalog.component) {
        const subjects = plans.flatMap(({ id }) => machines.map((machine) => ({ machine: machine.name, subject: id })));
        const { more } = await ctx.runMutation(catalog.component.lib.deleteSubjectHistory, {
          subjects,
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        });
        if (more) return { deleted: 0, more: true };
      }
    } else {
      // Its deadlines go with it. A failure the component holds for one is stale, and the loop clears it when it next runs.
      const facts = plans.flatMap(({ id, row, busy }) =>
        machines
          .filter((machine) => machine.manifest.history)
          .map((machine) => ({
            machine: machine.name,
            subject: id,
            kind: "purged" as const,
            event: "",
            from: String((row[machine.field] as State)?.kind),
            to: "",
            by: "server",
            reasons: busy.includes(machine) ? ["forced"] : [],
          })),
      );
      if (facts.length) await ctx.runMutation(catalog.component!.lib.record, { facts });
    }
    for (const { id } of plans) await db.delete(id);
    return { deleted: plans.length, more: false };
  }

  // The public machine: what an app calls. Every method needs the machine to be in a catalog.
  const machine = {
    ...{ name, table, field, manifest },
    events: validatorsOf((type) => !startOnly.has(type)),
    startEvents: validatorsOf((type) => startEvents.has(type)),
    get results() {
      return (results ??= resultsOf());
    },
    async create(ctx: AnyCtx, fields: Loose, event: Event) {
      const catalog = catalogOf(runtime);
      const result = await exclusive(ctx, async (shared) => {
        const created = await birth(ctx, runtime, fields, event, sender(event, ctx), shared);
        if (created.status === "done") await flushJobs(ctx, catalog, shared);
        return created;
      });
      if (result.status === "rejected") throwRefused(result);
      const { id, from, to } = result;
      return { id, from, to };
    },
    async tryCreate(ctx: AnyCtx, fields: Loose, event: Event) {
      const catalog = catalogOf(runtime);
      return await exclusive(ctx, async (shared) => {
        const created = await birth(ctx, runtime, fields, event, sender(event, ctx), shared);
        if (created.status === "done") await flushJobs(ctx, catalog, shared);
        return created;
      });
    },
    async send(ctx: AnyCtx, id: string, event: Event) {
      const catalog = catalogOf(runtime);
      const result = await exclusive(ctx, async (shared) => {
        const sent = await runtime.apply(ctx, id, event, sender(event, ctx), { id, depth: 0, run: shared });
        if (sent.status === "done") await flushJobs(ctx, catalog, shared);
        return sent;
      });
      if (result.status === "rejected") throwRefused(result);
      const { from, to, created } = result;
      return { from, to, created };
    },
    async trySend(ctx: AnyCtx, id: string, event: Event) {
      const catalog = catalogOf(runtime);
      return await exclusive(ctx, async (shared) => {
        const sent = await runtime.apply(ctx, id, event, sender(event, ctx), { id, depth: 0, run: shared });
        if (sent.status === "done") await flushJobs(ctx, catalog, shared);
        return sent;
      });
    },
    inspect,
    async survey(ctx: AnyCtx, id: string, options?: SurveyOptions) {
      internalOnly(ctx, `${name}.survey`);
      return await survey(ctx, id, options);
    },
    async purge(ctx: AnyCtx, id: string, options: PurgeOptions = {}): Promise<{ deleted: boolean; more: boolean }> {
      catalogOf(runtime);
      internalOnly(ctx, `${name}.purge`);
      if (options.dropHistory) checkLimit(options.limit);
      return await exclusive(ctx, async (shared) => {
        const db = raw(ctx);
        const normal = db.normalizeId(table as never, id);
        const row = (normal && ((await db.get(normal)) as Loose | null)) || fail("NOT_FOUND", `No ${table} row with that ID.`);
        const { deleted, more } = await purgeRows(ctx, [{ id: normal as GenericId<string>, row }], options, shared);
        return { deleted: deleted > 0, more };
      });
    },
    async purgeMany(ctx: AnyCtx, ids: readonly string[], options: PurgeOptions = {}): Promise<{ deleted: number; more: boolean }> {
      catalogOf(runtime);
      internalOnly(ctx, `${name}.purgeMany`);
      if (options.dropHistory) checkLimit(options.limit);
      return await exclusive(ctx, async (shared) => {
        const db = raw(ctx);
        const seen = new Set<string>();
        const targets: { id: GenericId<string>; row: Loose }[] = [];
        for (const id of ids) {
          const normal = db.normalizeId(table as never, id);
          if (!normal || seen.has(normal)) continue;
          seen.add(normal);
          const row = (await db.get(normal)) as Loose | null;
          if (row) targets.push({ id: normal as GenericId<string>, row });
        }
        if (!targets.length) return { deleted: 0, more: false };
        return await purgeRows(ctx, targets, options, shared);
      });
    },
    async listHistory(ctx: HistoryCtx, id: string, { paginationOpts, order }: { paginationOpts: PaginationOptions; order?: "asc" | "desc" }) {
      const { component } = catalogOf(runtime);
      if (!manifest.history || !component) return { page: [], isDone: true, continueCursor: "" };
      return await ctx.runQuery(component.lib.list, { machine: name, subject: id, order, paginationOpts });
    },
  };
  runtimes.set(machine, runtime);
  return machine as unknown as Machine<DataModelFromSchemaDefinition<Schema>, C>;
}

// -------------------------------------------------------------- The catalog

// The one line that exports the catalog's functions, as the load-time errors name it.
const FUNCTIONS_LINE = "export const { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop, pruneHistory, deleteSubjectHistory } = machines.defineFunctions();";

/**
 * Every machine, in one list, and the app's builders, made from Convex's
 * `mutation`, `internalMutation` and `internalQuery`: its generic ones, or
 * the app's own where it has wrapped them. The catalog's functions, the
 * diagrams and the checks take them from here too. Throws, with every
 * problem at once, if a state field in the schema has no machine or two, or
 * if a link or a create doesn't line up.
 *
 * `functions` names the three functions the library calls back in the app,
 * which timers and `ignore` links need: `internal.machines`, once
 * convex/machines.ts exports `machines.defineFunctions()`. `deliverEvent`
 * runs each delivery, a timer's or a link's, in a sub-transaction of its
 * own, and `findDueTimers` and `deliverDueTimers` are what the component's
 * one Batch Worker loop calls to find the rows due and deliver them: a
 * component can't read the app's tables. An app with timers also passes `component`, and each timed
 * state's table has an index on its deadline. `component` is this package's
 * component, installed in convex.config.ts, which every machine that keeps
 * history needs, and timers, whose failures it records:
 * `components.stateMachines`. `notMachines` lists state fields that aren't
 * machines yet, as "table.field": the app writes them like any other field,
 * and nothing checks them, until a machine takes one and it comes off the list.
 */
export function defineMachines<Schema extends AnySchema, const Free extends StatePaths<DataModelFromSchemaDefinition<Schema>> = never>(
  schema: Schema,
  machines: readonly AnyMachine[],
  options: {
    mutation?: MutationBuilder<DataModelFromSchemaDefinition<Schema>, "public">;
    internalMutation?: MutationBuilder<DataModelFromSchemaDefinition<Schema>, "internal">;
    internalQuery?: QueryBuilder<DataModelFromSchemaDefinition<Schema>, "internal">;
    functions?: CatalogFunctions;
    component?: ComponentApi;
    notMachines?: readonly Free[];
  } = {},
) {
  type DM = DataModelFromSchemaDefinition<Schema>;
  const runs = machines.map(runtimeOf);
  const byName = new Map(runs.map((run) => [run.name, run]));
  const free = new Set<string>(options.notMachines ?? []);
  const owned = stateFields(schema, free);
  const problems = linkProblems(runs.map((run) => run.manifest));
  for (const [table, fields] of stateFields(schema))
    for (const field of fields) {
      const holders = runs.filter((run) => run.table === table && run.field === field).map((run) => run.name);
      if (!holders.length && !free.has(`${table}.${field}`)) problems.push(`${table}.${field} holds a state union, but no machine in the catalog is on it.`);
      if (holders.length && free.has(`${table}.${field}`)) problems.push(`${table}.${field} is in notMachines, but ${holders.join(" and ")} is on it: take it off the list.`);
      if (holders.length > 1) problems.push(`${table}.${field} belongs to ${holders.join(" and ")}: a state field has one machine.`);
    }
  for (const entry of free) {
    const [table, field] = [entry.slice(0, entry.indexOf(".")), entry.slice(entry.indexOf(".") + 1)];
    if (!entry.includes(".") || !stateFields(schema).get(table)?.includes(field))
      problems.push(`notMachines has "${entry}", which isn't a state field in the schema: name it "table.field", where the field is \`state\` or \`<name>State\` holding a union tagged with \`kind\`.`);
  }
  // Machines on one row are born together: by the same events, from the same
  // senders, with the same payloads, as `birth` checks one event against each.
  const starts = ({ manifest, rules }: Runtime) =>
    [
      ...new Set(
        manifest.transitions
          .filter((item) => item.from === "start")
          .map((item) => {
            const from = manifest.events.find((e) => e.type === item.event)!.from;
            const payload = v.object(rules.events[from][item.event]) as unknown as { json: unknown };
            return `${item.event} from ${from} ${JSON.stringify(payload.json, sortedKeys)}`;
          }),
      ),
    ]
      .sort()
      .join(", ");
  for (const run of runs) {
    if (runs.filter((other) => other.name === run.name).length > 1) problems.push(`Two machines are named "${run.name}".`);
    if (run.catalog) problems.push(`${run.name} is already in a catalog: an app has one, in convex/machines.ts.`);
    const sibling = runs.find((other) => other !== run && other.table === run.table && starts(other) !== starts(run));
    if (sibling)
      problems.push(`${[run.name, sibling.name].sort().join(" and ")} share ${run.table}, so their starts take the same events, from the same senders, with the same payloads.`);
    if (!stateFields(schema).get(run.table)?.includes(run.field)) problems.push(`${run.name}'s ${run.table}.${run.field} isn't a state union in this schema.`);
    for (const role of Object.keys(run.rules.callers ?? {})) if (byName.has(role)) problems.push(`${run.name}'s role "${role}" is also a machine's name.`);
    if (!options.component && run.manifest.history)
      problems.push(`${run.name} keeps history, so install the stateMachines component and pass \`component\`: components.stateMachines. Or set \`history: false\` on it.`);
  }
  // Each timer the loop watches: a deadline field, and the index it finds the rows due through.
  type Watch = { run: Runtime; kind: string; event: string; at: string; index: string };
  const watches: Watch[] = [];
  const timedRuns = runs.filter((run) => run.manifest.states.some((state) => state.timers.length));
  // Timers and `ignore` links run through the app's functions: the loop's two, and `deliverEvent`.
  const callsBack = runs.filter((run) => run.manifest.states.some((state) => state.timers.length) || run.manifest.transitions.some((item) => item.sends.some((send) => send.onRefused === "ignore")));
  if (callsBack.length && !options.functions)
    problems.push(
      `${callsBack.map((run) => run.name).join(", ")} ${callsBack.length > 1 ? "have" : "has"} timers or ignore links, which run through three of the app's functions: ` +
        `the stateMachines component's loop calls findDueTimers and deliverDueTimers, and each delivery, a timer's or a link's, is a sub-transaction of deliverEvent. ` +
        `Pass the catalog \`functions: internal.machines\`, and add to convex/machines.ts:\n  ${FUNCTIONS_LINE}`,
    );
  for (const run of timedRuns) {
    const timed = run.manifest.states.filter((state) => state.timers.length);
    if (!options.component) problems.push(`${run.name} has timers, whose failures the stateMachines component records, so pass \`component\`: components.stateMachines.`);
    const indexes = indexesOf(schema, run.table);
    for (const state of timed)
      for (const { event, at, after } of state.timers) {
        if (at === undefined) {
          problems.push(`${run.name}'s ${state.kind} has timer ${event} with only \`after\`: each timer names the deadline field in its state that holds when it's due, \`{ at: "<field>", after: ${after} }\`, with \`<field>: v.number()\` in ${state.kind}'s member of the union, and its index.`);
          continue;
        }
        const [kindPath, atPath] = [`${run.field}.kind`, `${run.field}.${at}`];
        const index = indexes.find((item) => item.fields[0] === kindPath && item.fields[1] === atPath);
        if (!index) problems.push(`${run.table} needs an index for ${run.name}'s ${event} timer, so the loop finds the rows due: add \`.index("by_${run.field}_${at}", ["${kindPath}", "${atPath}"])\`.`);
        else watches.push({ run, kind: state.kind, event, at, index: index.indexDescriptor });
        const choices = run.manifest.transitions.filter((item) => item.from === state.kind && item.event === event);
        if (!choices.length || choices[choices.length - 1].guards.length)
          problems.push(`${run.name}'s ${state.kind} takes ${event} from a timer, so it always needs somewhere to go: end its choices with one that has no guard.`);
      }
  }
  if (problems.length) throw new Error(`defineMachines:\n- ${[...new Set(problems)].join("\n- ")}`);
  const refs = options.functions;
  const catalog: Catalog = { machines: byName, owned, deliverEvent: refs?.deliverEvent, component: options.component, timers: refs && { work: refs.findDueTimers, run: refs.deliverDueTimers } };
  for (const run of runs) run.catalog = catalog;
  const machineOf = (name: string) => {
    const run = byName.get(name);
    if (!run) throw new Error(`No machine "${name}" in the catalog.`);
    return run;
  };
  // A deadline's delivery, from the loop: one row, in a sub-transaction of its own. The loop read an older snapshot, so
  // if the row is gone or its deadline moved (it left the state, or a step set a new one), nothing happens. A refusal,
  // or a step that leaves the row in its state with that deadline still past, throws: the loop records the failure, and
  // the row stays as it was, overdue, until a try gets through.
  async function fire(ctx: AnyCtx, run: Runtime, { id, state, event, dueAt }: { id: string; state?: string; event: string; dueAt: number }, shared: Run): Promise<Delivered> {
    const db = raw(ctx);
    const normal = db.normalizeId(run.table as never, id);
    const before = (normal && ((await db.get(normal)) as Loose | null)?.[run.field]) as State | undefined;
    const at = before && run.manifest.states.find((each) => each.kind === before.kind)?.timers.find((timer) => timer.event === event)?.at;
    // Only the deadline the row holds, in its state, once it has passed: a timer never fires early.
    if (!before || at === undefined || before[at] !== dueAt || dueAt > Date.now() || (state !== undefined && before.kind !== state)) return { status: "skipped", reasons: [], budget: shared.budget };
    delivering.add(db);
    const result = await run.apply(ctx, id, { type: event }, { kind: "timer" }, { id, depth: 0, run: shared });
    if (result.status === "rejected") fail("TIMER_REFUSED", `${run.name}'s ${before.kind} refused its ${event} timer: ${result.reasons.join(" ")}`);
    const checkDue = async () => {
      const after = ((await db.get(normal!)) as Loose | null)?.[run.field] as State | undefined;
      if (after?.kind === before.kind && (after[at] as number) <= Date.now())
        fail("STILL_DUE", `${run.name}'s ${event} timer fired, and the row is still ${before.kind} with ${at} in the past: its step must set a later ${at}, or leave ${before.kind}.`);
    };
    await checkDue();
    if (shared.jobs.length) {
      await flushJobs(ctx, catalog, shared);
      // A job can put the row back on an expired deadline.
      await checkDue();
    }
    return { status: result.status, reasons: [], budget: shared.budget };
  }
  // The app's mutation builders (convex-helpers' customMutation): a guarded
  // db, and after the handler returns, a machine step that threw once it had
  // begun writing fails the mutation, even if the handler caught it. Only
  // the internal ones add the brand, and nothing else here exposes it.
  const builder = <Extra extends object>(extra: Extra) => ({
    args: {},
    input: (ctx: GenericMutationCtx<DM>) => ({
      ctx: { db: guardDb(raw(ctx), owned) as unknown as GuardedDb<DM, Free>, ...({ [GUARDED]: true } as object), ...extra },
      args: {},
      onSuccess: () => {
        if (failures.has(raw(ctx))) throw failures.get(raw(ctx));
      },
    }),
  });

  // Convex's generic builders are what an app's _generated/server re-exports, typed by its schema.
  const mutation = customMutation(options.mutation ?? (mutationGeneric as MutationBuilder<DM, "public">), builder({}));
  const internalMutation = customMutation(options.internalMutation ?? (internalMutationGeneric as MutationBuilder<DM, "internal">), builder({ [INTERNAL]: true } as InternalCtx));
  const internalQuery = customQuery(options.internalQuery ?? (internalQueryGeneric as QueryBuilder<DM, "internal">), {
    args: {},
    input: () => ({ ctx: { [INTERNAL]: true } as InternalCtx, args: {} }),
  });

  // The handlers behind the catalog's functions: on the catalog too, for a test or an app that wraps one.
  const handlers = {
    /**
     * The handler of `deliverEvent`, the delivery mutation.
     * A timer's event at its deadline (`dueAt`), as the loop delivers it:
     * skipped unless the row still holds that deadline and it has passed, and a refusal, or a
     * step that leaves it due, throws for the loop to record. Or an `ignore`
     * link's event, which its sender runs by ctx.runMutation: a
     * sub-transaction, whose refusal comes back as LINK_REFUSED with the
     * budget it left. Anything else is skipped.
     */
    async deliverEvent(ctx: StepCtx<DM> & InternalCtx, args: DeliveryArgs): Promise<Delivered> {
      internalOnly(ctx, "machines.deliverEvent");
      const [run, c, link] = [machineOf(args.machine), ctx as unknown as AnyCtx, args.link];
      const db = raw(c);
      if (link?.loop) delivering.add(db);
      if (!link)
        return await exclusive(c, async (shared) => (args.dueAt === undefined ? { status: "skipped", reasons: [], budget: shared.budget } : await fire(c, run, { ...args, dueAt: args.dueAt }, shared)));
      return await exclusive(
        c,
        async (shared) => {
          try {
            const by: By = { kind: "link", machine: link.machine, id: link.id };
            const result = await run.apply(c, args.id, { type: args.event }, by, { id: args.id, depth: within(link.depth, MAX_LINK_DEPTH), run: shared });
            return {
              status: result.status,
              reasons: result.status === "rejected" ? result.reasons : [],
              budget: shared.budget,
              ...(result.status === "done" && shared.jobs.length ? { jobs: shared.jobs } : {}),
            };
          } catch (error) {
            // A refusal goes back with the budget its branch left. A bug the step remembered can't pass for one.
            const failure = failures.has(db) && !refused(failures.get(db)) ? failures.get(db) : error;
            throw refused(failure) ? new ConvexError({ ...(failure as ConvexError<{ code: string; message: string }>).data, budget: shared.budget }) : failure;
          }
        },
        within(link.budget, LINK_BUDGET),
      );
    },
    /**
     * The handler of `findDueTimers`, the deadline loop's work query.
     * The rows whose deadline has passed, through each timer's index, oldest
     * first across all timers: up to 25 in all. A row whose delivery failed
     * waits for its retry, and a timer with 50 rows failing in one state isn't
     * scanned until `retryFailingTimers`. With nothing due, the loop sleeps
     * until the next deadline or retry (at most 7 days at a time), and with
     * neither, it sleeps until a step that sets a deadline, or
     * `wakeTimerLoop`, pings it.
     */
    async findDueTimers(ctx: ReadCtx<DM> & InternalCtx, _args: Infer<typeof findDueTimersArgs>): Promise<TimerWork> {
      internalOnly(ctx, "machines.findDueTimers");
      const db = raw(ctx);
      const now = Date.now();
      const failing = catalog.component ? await listTimerFailures(ctx, catalog.component) : [];
      const failure = new Map(failing.map((item) => [`${item.machine} ${item.subject} ${item.state} ${item.event}`, item]));
      const count = new Map<string, number>();
      for (const item of failing) count.set(`${item.machine} ${item.state} ${item.event}`, (count.get(`${item.machine} ${item.state} ${item.event}`) ?? 0) + 1);
      const failingOn = (watch: Watch) => count.get(`${watch.run.name} ${watch.kind} ${watch.event}`) ?? 0;
      const range = (watch: Watch) => (q: Range) => q.eq(`${watch.run.field}.kind`, watch.kind);
      const scan = (watch: Watch, within: (q: Range) => Range) => db.query(watch.run.table as never).withIndex(watch.index as never, within as never);
      const due: TimerBatch["items"] = [];
      const waiting = new Set<(typeof failing)[number]>();
      for (const watch of watches) {
        if (failingOn(watch) >= FAILING_CAP) continue;
        const atPath = `${watch.run.field}.${watch.at}`;
        // Every number up to now: a deadline below zero is long past too, and -0 sorts below 0.
        // Enough to fill the batch past the rows that are waiting for a retry, which sort among the due ones.
        for (const row of (await scan(watch, (q) => range(watch)(q).gte(atPath, Number.NEGATIVE_INFINITY).lte(atPath, now)).take(BATCH + failingOn(watch))) as Loose[]) {
          const dueAt = (row[watch.run.field] as Loose)[watch.at] as number;
          const known = failure.get(`${watch.run.name} ${row._id as string} ${watch.kind} ${watch.event}`);
          if (known && known.dueAt === dueAt && known.retryAt > now) {
            // This scan already confirmed the failure still matches the row.
            waiting.add(known);
            continue;
          }
          due.push({ machine: watch.run.name, id: row._id as string, state: watch.kind, event: watch.event, dueAt, ...(known ? { failed: true } : {}) });
        }
      }
      // The most overdue first, whichever timer, so a timer with a standing backlog doesn't hold up the others.
      const items = due.sort((a, b) => a.dueAt - b.dueAt).slice(0, BATCH);
      // A failure whose row no longer has that deadline (it moved on, or is gone), and isn't being delivered anew.
      const sent = new Set(items.map((item) => `${item.machine} ${item.id} ${item.state} ${item.event}`));
      const stale: TimerBatch["stale"] = [];
      for (const item of failing) {
        if (waiting.has(item) || sent.has(`${item.machine} ${item.subject} ${item.state} ${item.event}`)) continue;
        const run = byName.get(item.machine);
        const normal = run && db.normalizeId(run.table as never, item.subject);
        const state = (normal && ((await db.get(normal)) as Loose | null)?.[run.field]) as State | undefined;
        const at = state?.kind === item.state ? run!.manifest.states.find((each) => each.kind === state.kind)?.timers.find((timer) => timer.event === item.event)?.at : undefined;
        if (at === undefined || state![at] !== item.dueAt) {
          stale.push({ machine: item.machine, subject: item.subject, state: item.state, event: item.event });
          // Each cleanup costs a component mutation. Leave room for deliveries
          // and let the next worker run pick up the rest before sleeping.
          if (stale.length === BATCH) break;
        } else if ((count.get(`${item.machine} ${item.state} ${item.event}`) ?? 0) < FAILING_CAP) waiting.add(item);
      }
      if (items.length || stale.length) return { kind: "work", batch: { items, stale } };
      // Asleep until the next deadline or retry. With neither, fully asleep: nothing runs until a ping.
      let wakeAt = Infinity;
      for (const watch of watches) {
        if (failingOn(watch) >= FAILING_CAP) continue;
        const atPath = `${watch.run.field}.${watch.at}`;
        const next = (await scan(watch, (q) => range(watch)(q).gt(atPath, now)).first()) as Loose | null;
        const dueAt = next && ((next[watch.run.field] as Loose)[watch.at] as number);
        if (Number.isFinite(dueAt)) wakeAt = Math.min(wakeAt, dueAt as number);
      }
      for (const item of waiting) wakeAt = Math.min(wakeAt, item.retryAt);
      if (wakeAt === Infinity) return { kind: "idle", cooldownMs: 0 };
      // A deadline past the longest sleep (or a nonsense one, such as Number.MAX_SAFE_INTEGER) only wakes the loop to sleep again.
      return { kind: "idle", cooldownMs: 0, timeoutMs: Math.min(MAX_SLEEP_MS, Math.max(0, wakeAt - now)) };
    },
    /**
     * The handler of `deliverDueTimers`, the deadline loop's worker mutation.
     * Each row's delivery is a sub-transaction of its own: one that throws is
     * undone and recorded, with its next try after a backoff, and the rest go
     * on. It never throws for a row, as that would stop every timer until the
     * worker's monitor restarts the loop.
     */
    async deliverDueTimers(ctx: Omit<GenericMutationCtx<DM>, "db"> & { db: object } & InternalCtx, { items, stale }: TimerBatch): Promise<null> {
      internalOnly(ctx, "machines.deliverDueTimers");
      const c = ctx as unknown as AnyCtx;
      const component = catalog.component!;
      for (const { failed, ...item } of items) {
        const key = { machine: item.machine, subject: item.id, state: item.state, event: item.event };
        try {
          await c.runMutation(catalog.deliverEvent!, item);
        } catch (error) {
          await c.runMutation(component.lib.timerFailed, { ...key, dueAt: item.dueAt, error: errorText(error) });
          continue;
        }
        if (failed) await c.runMutation(component.lib.timerResolved, key);
      }
      for (const key of stale) await c.runMutation(component.lib.timerResolved, key);
      return null;
    },
    /** For an operator, a cron or a page: the deadline timers whose delivery is failing, with the state, the error and the next try. It only reads. */
    async listFailingTimers(ctx: ReadCtx<DM> & InternalCtx) {
      internalOnly(ctx, "machines.listFailingTimers");
      return catalog.component ? await listTimerFailures(ctx, catalog.component) : [];
    },
    /**
     * For an operator, once the bug is fixed: forgets the failures of a
     * machine's timer in a state (or of a machine's state, a machine's, or
     * all), so the loop tries those rows now. Returns how many.
     */
    async retryFailingTimers(ctx: Omit<GenericMutationCtx<DM>, "db"> & { db: object } & InternalCtx, args: { machine?: string; state?: string; event?: string } = {}) {
      internalOnly(ctx, "machines.retryFailingTimers");
      if (!catalog.component || !catalog.timers) return 0;
      const retried = await (ctx as unknown as AnyCtx).runMutation(catalog.component.lib.retryTimers, args);
      await pingWorker(ctx as unknown as AnyCtx, catalog.component, catalog.timers);
      return retried;
    },
    /**
     * For a migration, an import, or any code that writes deadlines without
     * the library, and after the catalog's `timers` is switched on with rows
     * already holding deadlines: wakes the deadline loop, registering its
     * worker if no step ever has, so it scans every timer. The loop only
     * learns of a deadline from the library's own steps, and may be asleep
     * until a later one, or with none, fully asleep.
     */
    async wakeTimerLoop(ctx: Omit<GenericMutationCtx<DM>, "db"> & { db: object } & InternalCtx) {
      internalOnly(ctx, "machines.wakeTimerLoop");
      if (catalog.timers && catalog.component) await pingWorker(ctx as unknown as AnyCtx, catalog.component, catalog.timers);
      return null;
    },
    /** For an operator or a cron: deletes up to 500 history rows written before `before` (ms), oldest first. Run it until `more` is false. */
    async pruneHistory(ctx: StepCtx<DM> & InternalCtx, { before }: { before: number }) {
      internalOnly(ctx, "machines.pruneHistory");
      if (!catalog.component) return { deleted: 0, more: false };
      return await (ctx as unknown as AnyCtx).runMutation(catalog.component.lib.prune, { before });
    },
    /** Deletes up to `limit` (default 500) history and failing-timer rows for the given `(machine, subject)` pairs. Run until `more` is false. */
    async deleteSubjectHistory(ctx: StepCtx<DM> & InternalCtx, args: { subjects: readonly { machine: string; subject: string }[]; limit?: number }) {
      internalOnly(ctx, "machines.deleteSubjectHistory");
      if (args.limit !== undefined && (!Number.isFinite(args.limit) || args.limit < 1)) throw new Error("`limit` must be a finite number >= 1.");
      if (!catalog.component) return { deletedHistory: 0, deletedFailures: 0, more: false };
      return await (ctx as unknown as AnyCtx).runMutation(catalog.component.lib.deleteSubjectHistory, {
        subjects: [...args.subjects],
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
    },
  };
  return {
    /** Every machine's manifest, for the diagrams. */
    manifests: runs.map((run) => run.manifest),
    /** The app's `mutation`: its db can't write a machine's state or delete its rows. */
    mutation,
    /** The app's `internalMutation`: the same, and the internal brand, which `server` events, purge and the functions below need. */
    internalMutation,
    /** The app's `internalQuery`: the internal brand on a query's ctx, so a page can watch `listFailingTimers` live. A query can't write, so its db isn't guarded. */
    internalQuery,
    ...handlers,
    /**
     * The catalog's functions, registered, for convex/machines.ts to export:
     *
     *   export const { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop, pruneHistory, deleteSubjectHistory } = machines.defineFunctions();
     *
     * All are internal. `deliverEvent` runs the loop's deliveries and
     * `ignore` links, and `findDueTimers` and `deliverDueTimers` are the
     * loop's own: the catalog finds these three by their names, through
     * `functions: internal.machines`. The rest are an operator's:
     * `npx convex run machines:listFailingTimers`.
     */
    defineFunctions() {
      return {
        deliverEvent: internalMutation({ args: deliverEventArgs, handler: handlers.deliverEvent }),
        findDueTimers: internalQuery({ args: findDueTimersArgs, returns: findDueTimersReturns, handler: handlers.findDueTimers }),
        deliverDueTimers: internalMutation({ args: deliverDueTimersArgs, returns: deliverDueTimersReturns, handler: handlers.deliverDueTimers }),
        listFailingTimers: internalQuery({ args: {}, handler: handlers.listFailingTimers }),
        retryFailingTimers: internalMutation({ args: { machine: v.optional(v.string()), state: v.optional(v.string()), event: v.optional(v.string()) }, handler: handlers.retryFailingTimers }),
        wakeTimerLoop: internalMutation({ args: {}, handler: handlers.wakeTimerLoop }),
        pruneHistory: internalMutation({ args: { before: v.number() }, handler: handlers.pruneHistory }),
        deleteSubjectHistory: internalMutation({
          args: { subjects: v.array(v.object({ machine: v.string(), subject: v.string() })), limit: v.optional(v.number()) },
          handler: handlers.deleteSubjectHistory,
        }),
      };
    },
    /**
     * For a page that draws the machines (viewer/): its reads, and an
     * operator's send and create. A page calls public functions, so these
     * don't take the internal brand: each runs the app's `read` check first,
     * and answers null when it says no. `sendEvent` and `createRow` go past the
     * roles' checks, so they also need the app's `send` check, and with none
     * passed they always refuse. `defineFunctions()` registers all six, for
     * convex/viewer.ts to export. The handlers are here too, for an app that
     * wraps one (their args are `viewerArgs`). See ./viewer.ts.
     */
    defineViewer(checks: ViewerChecks<DM>) {
      const history = async (run: Runtime, ctx: HistoryCtx, id: string, numItems: number) =>
        run.manifest.history && catalog.component
          ? await ctx.runQuery(catalog.component.lib.list, { machine: run.name, subject: id, order: "desc", paginationOpts: { numItems, cursor: null } })
          : { page: [], isDone: true, continueCursor: "" };
      const viewer = makeViewer<DM>(
        {
          tables: Object.fromEntries(Object.entries(tablesOf(schema)).map(([table, definition]) => [table, { validator: definition.validator, indexes: indexesOf(schema, table) }])),
          owned,
          raw,
          runs: runs.map((run) => ({
            ...{ name: run.name, table: run.table, field: run.field, manifest: run.manifest, events: run.rules.events as never },
            // Its pending timers: the deadlines in its state.
            pending: (doc: Loose) => deadlines(run.manifest.states.find((state) => state.kind === (doc[run.field] as State)?.kind), (doc[run.field] ?? {}) as Loose),
            survey: (ctx, id, options) => run.survey(ctx as unknown as AnyCtx, id, options),
            listHistory: (ctx, id, numItems) => history(run, ctx, id, numItems),
            // Past the role's check, and recorded as the operator's. Everything else is `send`'s and `create`'s.
            send: (ctx, id, event) =>
              exclusive(ctx, async (shared) => {
                const sent = await run.apply(ctx as unknown as AnyCtx, id, event, run.operator(event), { id, depth: 0, run: shared });
                if (sent.status === "done") await flushJobs(ctx as unknown as AnyCtx, catalog, shared);
                return sent;
              }),
            create: (ctx, fields, event) =>
              exclusive(ctx, async (shared) => {
                const created = await birth(ctx as unknown as AnyCtx, run, fields, event, run.operator(event), shared);
                if (created.status === "done") await flushJobs(ctx as unknown as AnyCtx, catalog, shared);
                return created;
              }),
          })),
        },
        checks,
      );
      return {
        ...viewer,
        /**
         * The viewer's six functions, registered: the reads as public
         * queries, and `sendEvent` and `createRow` with the catalog's `mutation`.
         * An app that wraps Convex's `query` or `mutation` (for its auth,
         * say) passes its own. A mutation it passes is guarded as the
         * catalog's is.
         */
        defineFunctions(builders: { query?: QueryBuilder<DM, "public">; mutation?: MutationBuilder<DM, "public"> } = {}) {
          const query = builders.query ?? (queryGeneric as QueryBuilder<DM, "public">);
          const write = builders.mutation ? customMutation(builders.mutation, builder({})) : mutation;
          return {
            getOverview: query({ args: viewerArgs.getOverview, handler: viewer.getOverview }),
            countRowsByState: query({ args: viewerArgs.countRowsByState, handler: viewer.countRowsByState }),
            listRows: query({ args: viewerArgs.listRows, handler: viewer.listRows }),
            findRow: query({ args: viewerArgs.findRow, handler: viewer.findRow }),
            sendEvent: write({ args: viewerArgs.sendEvent, handler: viewer.sendEvent }),
            createRow: write({ args: viewerArgs.createRow, handler: viewer.createRow }),
          };
        },
      };
    },
  };
}
/**
 * The catalog's type, to write on `machines`: its `functions` are typed by
 * the module that exports them. `Free` is its `notMachines`: `Machines<typeof
 * schema, "renewals.state">`.
 */
export type Machines<Schema extends AnySchema, Free extends StatePaths<DataModelFromSchemaDefinition<Schema>> = never> = ReturnType<typeof defineMachines<Schema, Free>>;

// --------------------------------------------------- Checks and manifest

// A description, carried only where the rules have one, so a manifest without them is as it was.
const described = (rule: Described | undefined) => (rule?.description === undefined ? {} : { description: rule.description });

/** A validator's type as TypeScript would write it, for the viewer's schema of a state or a payload: `string`, `Id<"posts">`, `"a" | "b"`. */
function typeName(validator: AnyValidator): string {
  const it = validator as AnyValidator & { kind: string; tableName?: string; element?: AnyValidator; value?: unknown };
  switch (it.kind) {
    case "float64":
      return "number";
    case "int64":
      return "bigint";
    case "id":
      return `Id<"${it.tableName}">`;
    case "literal":
      return JSON.stringify(it.value);
    case "array":
      return it.element ? `${typeName(it.element)}[]` : "array";
    case "union":
      return (it.members ?? []).map(typeName).join(" | ");
    case "record":
      return "record";
    default:
      return it.kind; // string, boolean, bytes, null, object, any
  }
}

function buildManifest(rules: Rules, field: string, members: Map<string, AnyValidator>): Manifest {
  return {
    name: rules.name,
    ...described(rules),
    table: rules.table,
    field,
    history: rules.history !== false,
    states: [...members].map(([kind, member]) => {
      const timers = Object.entries(rules.states[kind]?.timers ?? {}).map(([event, timer]) => ({
        ...{ event, ...("at" in timer ? { at: timer.at } : {}), ...(timer.after !== undefined ? { after: timer.after } : {}) },
        ...described(timer),
      }));
      const data = Object.entries(member.fields!).flatMap(([key, value]) => (key === "kind" ? [] : [value.isOptional === "optional" ? `${key}?` : key]));
      const fields = Object.entries(member.fields!).flatMap(([key, value]) => (key === "kind" ? [] : [{ name: key, type: typeName(value), optional: value.isOptional === "optional" }]));
      return { kind, ...described(rules.states[kind]), data, fields, final: !rules.states[kind]?.on && !timers.length, timers };
    }),
    events: Object.entries(rules.events).flatMap(([from, events]) =>
      Object.entries(events).map(([type, payload]) => ({
        ...{ type, from, fields: Object.entries(payload).map(([key, value]) => (value.isOptional === "optional" ? `${key}?` : key)) },
        payload: Object.entries(payload).map(([key, value]) => ({ name: key, type: typeName(value), optional: value.isOptional === "optional" })),
      })),
    ),
    callers: { ...rules.callers },
    guards: { ...rules.guards },
    transitions: ["start", ...members.keys()].flatMap((from) =>
      Object.entries(rules.states[from]?.on ?? {}).flatMap(([event, entry]) =>
        list<Transition>(entry).map((item, index, items) => {
          const jobs = list(item.job);
          return {
            ...{ from, event, to: item.to ?? null, guards: list(item.guard) },
            ...(item.effect ? { effect: item.effect } : {}),
            ...(jobs.length ? { jobs } : {}),
            sends: list(item.sends).map((send) => ({ machine: send.machine, event: send.event, onRefused: send.onRefused })),
            creates: list(item.creates).map((rule) => ({ machine: rule?.machine, event: rule?.event })),
            ...(Array.isArray(entry) && items.length > 1 ? { order: { index: index + 1, of: items.length } } : {}),
            ...described(item),
          };
        }),
      ),
    ),
  };
}

// A name like "constructor" is legal, but inherited methods aren't application code.
function hasImplementation(code: Record<string, unknown> | null | undefined, name: string) {
  return code != null && Object.hasOwn(code, name) && typeof code[name] === "function";
}

/** Throws on the mistakes the types can't see, or that plain JS makes. */
function check(rules: Rules, union: AnyValidator, members: Map<string, AnyValidator>, manifest: Manifest, code: LooseCode) {
  const problems: string[] = [];
  const kinds = new Set(members.keys());
  const events = new Map(manifest.events.map((event) => [event.type, event.from]));
  const roles = Object.keys(rules.callers ?? {});
  const timers = Object.values(rules.states).flatMap((state) => Object.keys(state.timers ?? {}));
  const all = union.members!.map((member) => member.fields!.kind.value as string);
  for (const kind of new Set(all.filter((kind, index) => all.indexOf(kind) !== index)))
    problems.push(`Two members of ${rules.table}.${manifest.field}'s union have kind "${kind}": each state has one.`);
  if (manifest.field !== "state" && !manifest.field.endsWith("State")) problems.push(`The field "${manifest.field}" should be \`state\`, or \`<name>State\`.`);
  for (const word of new Set([rules.name, ...roles, ...kinds, ...events.keys(), ...timers]))
    if (RESERVED.includes(word)) problems.push(`"${word}" is reserved, so it can't be a name.`);
    else if (!NAME.test(word)) problems.push(`"${word}" isn't a plain name: use letters, digits and _, like "timedOut".`);
  if (manifest.events.length !== events.size) problems.push(`An event is declared under two senders: each event has one.`);
  for (const [group, declared] of Object.entries(rules.events))
    for (const [type, payload] of Object.entries(declared)) {
      if ("type" in payload) problems.push(`${type}'s payload has a field named "type", which is the event's own: rename it.`);
      if (group !== "server" && !roles.includes(group) && Object.keys(payload).length) problems.push(`${type} comes from the ${group} machine: no payload, read its row by \`from.id\`.`);
    }
  for (const role of roles) {
    if (!Object.hasOwn(rules.events, role) || !rules.events[role]) problems.push(`Role "${role}" sends no events.`);
    if (!hasImplementation(code.callers, role)) problems.push(`Role "${role}" has no code in \`callers\`.`);
  }
  if (!rules.states.start?.on) problems.push(`It needs \`states.start\`: the events a row is born by.`);
  if (rules.states.start && "description" in rules.states.start) problems.push(`\`start\` isn't a state, so it has no description: describe its transitions instead.`);
  // `buildManifest` takes states from the schema's union, so a timer on `start` would never be armed.
  if (rules.states.start && "timers" in rules.states.start) problems.push(`\`states.start\` has timers, but there's no row yet to keep them on: put them on a state.`);
  const rulesOf = Object.values(rules.states);
  const explained: (Described | undefined)[] = [rules, ...rulesOf, ...rulesOf.flatMap((rule) => [...Object.values(rule.timers ?? {}), ...Object.values(rule.on ?? {}).flatMap((entry) => list<Transition>(entry))])];
  for (const rule of explained)
    if (rule?.description !== undefined && typeof rule.description !== "string") problems.push(`A description is ${JSON.stringify(rule.description)}: write it as a sentence, a string.`);
  for (const kind of kinds) if (!Object.hasOwn(rules.states, kind) || !rules.states[kind]) problems.push(`State "${kind}" (from the schema) has no rules.`);
  for (const [kind, rule] of Object.entries(rules.states)) {
    if (kind !== "start" && !kinds.has(kind)) problems.push(`"${kind}" isn't a state in the schema's union.`);
    if (rule.on && !Object.keys(rule.on).length) problems.push(`"${kind}" has \`on: {}\`: a final state, which takes no events, is written \`{}\`.`);
    for (const [event, entry] of Object.entries(rule.on ?? {})) {
      if (Array.isArray(entry) && !entry.length) problems.push(`"${kind}" on ${event} is an empty list, which takes the event and does nothing: give it a transition, or leave it out.`);
      for (const item of list<Transition>(entry))
        if (Array.isArray(item?.job) && !item.job.length) problems.push(`"${kind}" on ${event} has an empty \`job\` list: name a job, or leave \`job\` out.`);
    }
    for (const [timer, spec] of Object.entries(rule.timers ?? {})) {
      if (events.has(timer)) problems.push(`"${kind}"'s timer ${timer} has the name of an event.`);
      const at = "at" in spec ? members.get(kind)?.fields?.[spec.at] : undefined;
      if ("at" in spec && (at?.kind !== "float64" || at.isOptional !== "required")) problems.push(`"${kind}"'s timer ${timer} is at "${spec.at}", not a required number in its data.`);
      const twin = Object.entries(rule.timers!).find(([, other]) => "at" in spec && "at" in other && other.at === spec.at)?.[0];
      if (twin !== undefined && twin !== timer) problems.push(`"${kind}"'s timers ${twin} and ${timer} are both at "${spec.at}": each timer needs its own field.`);
      if (spec.after !== undefined && !(Number.isFinite(spec.after) && spec.after > 0)) problems.push(`"${kind}"'s timer ${timer} is after ${spec.after} ms: it must be finite and above 0.`);
      if (!manifest.transitions.some((item) => item.event === timer && item.from === kind)) problems.push(`"${kind}"'s timer ${timer} has no transition.`);
    }
  }
  for (const item of manifest.transitions) {
    const where = `"${item.from}" on ${item.event}`;
    const timer = Object.keys(rules.states[item.from]?.timers ?? {}).includes(item.event);
    if (timer && item.to === null && !item.effect && rules.states[item.from].timers![item.event].after === undefined)
      problems.push(`${where} stays: give it an effect to set a later deadline, or use \`after\`.`);
    if (!events.has(item.event) && !timer) problems.push(`${where}: no such event, or timer of this state.`);
    if (item.to !== null && !kinds.has(item.to)) problems.push(`${where} goes to unknown state "${item.to}".`);
    if (item.to === item.from) problems.push(`${where} goes to its own state: leave \`to\` out to stay. For a new deadline, set its timer's field.`);
    if (item.from === "start" && item.to === null) problems.push(`${where} needs \`to\`: the state the row starts in.`);
    if (item.from === "start" && item.creates.length) problems.push(`${where} can't create: its row doesn't exist yet.`);
    if (item.from === "start" && item.sends.length) problems.push(`${where} can't send: its row may be born inside its creator's step.`);
    // The library fills a deadline it owns, so a state with no other data needs no effect.
    const filled = manifest.states.find((state) => state.kind === item.to)?.timers.filter((timer) => timer.at !== undefined && timer.after !== undefined).length ?? 0;
    if (item.to !== null && !item.effect && Object.keys(members.get(item.to)?.fields ?? {}).length - filled > 1) problems.push(`${where} enters "${item.to}", whose data needs an effect.`);
    if (item.creates.length && !item.effect) problems.push(`${where} creates, but only an effect can: it has none.`);
    const creates = new Set<string>();
    for (const { machine, event } of item.creates) {
      if (typeof machine !== "string" || typeof event !== "string") problems.push(`${where}: \`creates\` is { machine, event }.`);
      else if (creates.has(`${machine}.${event}`)) problems.push(`${where} lists ${machine}.${event} twice in \`creates\`: one declaration covers any number of rows.`);
      else creates.add(`${machine}.${event}`);
    }
    for (const send of item.sends) {
      if (send.onRefused !== "rollback" && send.onRefused !== "ignore") problems.push(`${where} sends ${send.event} to ${send.machine}: say \`onRefused: "rollback"\` or \`"ignore"\`.`);
      if (timer && send.onRefused === "rollback") problems.push(`${where} is a timer's: its link sends with \`onRefused: "ignore"\`, or a refusal would fail the timer's step every time it's retried.`);
      if (!hasImplementation(code.links, `${send.machine}.${send.event}`)) problems.push(`Link "${send.machine}.${send.event}" has no code in \`links\`.`);
    }
    if (item.order && !item.guards.length && item.order.index < item.order.of) problems.push(`${where}: item ${item.order.index} has no guard, so the rest never run.`);
    for (const guard of item.guards) if (!Object.hasOwn(rules.guards ?? {}, guard) || !rules.guards?.[guard]) problems.push(`${where} uses undeclared guard "${guard}".`);
    if (item.effect && !hasImplementation(code.effects, item.effect)) problems.push(`Effect "${item.effect}" has no code.`);
    const seenJobs = new Set<string>();
    for (const jobName of item.jobs ?? []) {
      if (typeof jobName !== "string" || !NAME.test(jobName)) problems.push(`${where} has job ${JSON.stringify(jobName)}: use letters, digits and _, like "chargeCard".`);
      else if (seenJobs.has(jobName)) problems.push(`${where} lists job "${jobName}" twice.`);
      else {
        seenJobs.add(jobName);
        if (!hasImplementation(code.jobs, jobName)) problems.push(`Job "${jobName}" has no code in \`jobs\`.`);
      }
    }
  }
  for (const guard of Object.keys(rules.guards ?? {})) if (!hasImplementation(code.guards, guard)) problems.push(`Guard "${guard}" has no code.`);
  for (const type of events.keys()) if (!manifest.transitions.some((item) => item.event === type)) problems.push(`Event ${type} isn't handled by any state.`);
  if (problems.length) throw new Error(`defineMachine("${rules.name}"):\n- ${[...new Set(problems)].join("\n- ")}`);
}

/**
 * The links across machines: each `sends` names a machine that takes that
 * event from the sender, each `creates` a machine whose start takes its
 * event from the creator, and each event a machine takes from another is sent.
 */
function linkProblems(machines: Manifest[]): string[] {
  const problems: string[] = [];
  const byName = new Map(machines.map((machine) => [machine.name, machine]));
  const takes = (target: Manifest, from: string, event: string) => target.events.some((item) => item.type === event && item.from === from);
  const starts = (target: Manifest, event: string) => target.transitions.some((item) => item.from === "start" && item.event === event);
  for (const machine of machines) {
    for (const item of machine.transitions) {
      const where = `${machine.name} ${item.from} on ${item.event}`;
      for (const { machine: name, event } of item.creates)
        if (!byName.has(name)) problems.push(`${where} creates "${name}", which isn't defined.`);
        else if (!takes(byName.get(name)!, machine.name, event) || !starts(byName.get(name)!, event))
          problems.push(`${where} creates a ${name} by ${event}, but its start doesn't take ${event} from ${machine.name}.`);
      for (const { machine: target, event } of item.sends)
        if (!byName.has(target)) problems.push(`${where} sends to "${target}", which isn't defined.`);
        else if (!takes(byName.get(target)!, machine.name, event)) problems.push(`${where} sends ${event} to ${target}, which doesn't take it from ${machine.name}.`);
        else if (!byName.get(target)!.transitions.some((step) => step.from !== "start" && step.event === event))
          problems.push(`${where} sends ${event} to ${target}, which only takes it at start: a send needs an existing row.`);
    }
    for (const { type, from } of machine.events) {
      if (from === "server" || Object.hasOwn(machine.callers, from)) continue;
      const sender = byName.get(from);
      // `birth` starts every machine on the new row's table, so a `creates` naming any machine on this one's table sends this one the event too.
      const sent = sender?.transitions.some(
        (item) =>
          item.sends.some((link) => link.machine === machine.name && link.event === type) ||
          item.creates.some((link) => link.event === type && byName.get(link.machine)?.table === machine.table),
      );
      if (!sender) problems.push(`${machine.name} takes ${type} from "${from}", which isn't a role or a defined machine.`);
      else if (!sent) problems.push(`${machine.name} takes ${type} from ${from}, which never sends it.`);
    }
  }
  return problems;
}

/**
 * What has no description yet, across the catalog's manifests: each
 * machine, state, timer and transition, as one line, `version: state
 * building`. An app's diagrams check fails on any, so a rule and what it
 * means get written together. A blank description counts as none.
 */
export function listMissingDescriptions(machines: readonly Manifest[]): string[] {
  const missing = (rule: { description?: string }) => !rule.description?.trim();
  return machines.flatMap(({ name, ...machine }) => [
    ...(missing(machine) ? [`${name}: the machine`] : []),
    ...machine.states.flatMap((state) => [
      ...(missing(state) ? [`${name}: state ${state.kind}`] : []),
      ...state.timers.filter(missing).map((timer) => `${name}: ${state.kind}'s timer ${timer.event}`),
    ]),
    ...machine.transitions.filter(missing).map((item) => `${name}: ${item.from} on ${item.event}${item.order ? ` (${item.order.index} of ${item.order.of})` : ""}`),
  ]);
}
