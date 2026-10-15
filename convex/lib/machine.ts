// Convex-native state machines, v2: the schema is the state machine.
//
// The app declares each machine's states in its schema, with plain Convex
// validators: a union with one member per state, discriminated by `status`,
// each member carrying that state's own data. The union is either a field on
// the row (`stage: v.union(v.object({ status: v.literal("noApp") }), ...)`),
// so one row can hold several machines, or the row itself
// (`defineTable(v.union(...))`). So a project can't be `building` without its
// building version, and adding a state is adding a union member.
//
// A machine holds only the rules: transitions, guards, effects, timers,
// groups and links to other machines. TypeScript reads the state names and
// each state's data off the schema's types; at runtime they're read off the
// validator (the `v.union` members and their `v.literal` statuses), so the
// manifest and diagrams come from the same place the schema does.
//
// Everything runs in the caller's own Convex function and transaction:
//
//   send(ctx)      decide (read-only), run the effect, write the state, links, history
//   inspect(ctx)   decide only, for every event: what can happen, and why not
//   create(ctx)    insert a row in the initial state (and arm its timer)
//
// `decide` is the one code path both send and inspect use, so a button the
// page offers is the step the server will take (LBI #635).
import {
  makeFunctionReference,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  type FunctionReference,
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
  type Infer,
  type ObjectType,
  type PropertyValidators,
  type Validator,
  type Value,
} from "convex/values";
import type { ComponentApi } from "../history/_generated/component.js";

// ------------------------------------------------------------------ Timers

/** A timed state's member declares `timer: machineTimer`. Leaving the state drops it. */
export const machineTimer = v.object({
  // The pending delivery. Missing only once the timer is stuck, and between
  // a row's insert and its job's scheduling, inside `create`'s mutation: the
  // job needs the row's ID, and Convex can't give one out before the insert.
  job: v.optional(v.id("_scheduled_functions")),
  dueAt: v.number(),
  // 0 for the first delivery; each failed delivery retries with backoff.
  attempt: v.number(),
  lastError: v.optional(v.string()),
  // Gave up after maxAttempts. Shown by inspect; needs a person or a fix.
  stuck: v.optional(v.boolean()),
});
export type MachineTimer = Infer<typeof machineTimer>;

/** The args of the app's one timer mutation (convex/timers.ts). */
export const timerArgs = {
  machine: v.string(),
  id: v.string(),
  // The timer this delivery was scheduled for. It fires only if the row
  // still holds that timer: same due time, same attempt.
  dueAt: v.number(),
  attempt: v.number(),
  // Internal: the sub-transaction that actually fires it.
  fire: v.optional(v.boolean()),
};
export type TimerArgs = ObjectType<typeof timerArgs>;

/** The event type a timer delivers. Callers can't send it. */
export const TIMER_EVENT = "$after";
export type TimerEvent = { type: typeof TIMER_EVENT };

// --------------------------------------------------------- The rules (loose)

export type SendRule = {
  /** The machine to tell, by id. */
  machine: string;
  event: string;
  /** Where its row's ID is, on this row before the step: "projectId", "stage.building". */
  to: string;
};

export type TransitionRule = {
  /** Where it goes. Leave it out to stay put: a running timer keeps running. */
  to?: string;
  /** Named guards. All must pass, checked in order; reads stop at the first that fails. */
  guard?: string | readonly string[];
  /** Produces the next state's data, and does the step's writes. */
  effect?: string;
  /** Events the library sends to other machines once this step is saved. */
  sends?: SendRule | readonly SendRule[];
  /** Machines this step may create rows for (with their `create`). */
  starts?: string | readonly string[];
  label?: string;
  /** A short second line for the diagram, e.g. "9 credits". */
  note?: string;
  description?: string;
};
type OnRules = Record<string, TransitionRule | readonly TransitionRule[]>;
export type StateRule = {
  label?: string;
  description?: string;
  final?: true;
  on?: OnRules;
  /** Required on a state whose member has `timer: machineTimer`. */
  after?: TransitionRule & { ms: number };
};
export type GroupRule = {
  label?: string;
  description?: string;
  states: readonly string[];
  /** Applies to every state in the group. A state's own transition for the same event wins. */
  on?: OnRules;
};
export type Rules = {
  id: string;
  name?: string;
  description?: string;
  /** The table whose rows this machine runs on. */
  table: string;
  /** The union field that holds the state. Leave it out when the row itself is the union. */
  field?: string;
  /** Opt-in: a number field on the row, +1 per step, for `expectedRev` and history. */
  rev?: string;
  initial: string;
  /** Events callers can send, with their payloads as Convex validators. */
  events: Record<string, PropertyValidators>;
  /** Events only another machine's declared `sends` can deliver. */
  receives?: Record<string, { from: string }>;
  guards?: Record<string, { description: string; needsPayload?: boolean }>;
  effects?: Record<string, { description: string; returns: string }>;
  groups?: Record<string, GroupRule>;
  states: Record<string, StateRule>;
};

// ---------------------------------------------- Types read off the schema

type Doc<DM extends GenericDataModel, T> =
  T extends TableNamesInDataModel<DM> ? DocumentByName<DM, T> : never;
type FieldOf<C> = C extends { field: infer F extends string } ? F : never;
type RevOf<C> = C extends { rev: infer R extends string } ? R : never;
type IsTopLevel<C> = [FieldOf<C>] extends [never] ? true : false;
type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/** The union the machine runs on: the field's value, or the row itself. */
export type StateUnion<DM extends GenericDataModel, C> =
  IsTopLevel<C> extends true
    ? Doc<DM, TableOf<C>>
    : Doc<DM, TableOf<C>>[FieldOf<C> & keyof Doc<DM, TableOf<C>>];
type TableOf<C> = C extends { table: infer T extends string } ? T : never;
type StatusOf<U> = U extends { status: infer S extends string } ? S : never;
type MemberOf<U, K> = Extract<U, { status: K }>;
export type StatesOf<DM extends GenericDataModel, C> = StatusOf<StateUnion<DM, C>>;
type TimedStates<U> = U extends { status: infer S; timer: MachineTimer } ? S : never;

/** What the library owns in a member: the status, the timer and (row unions) the shared fields. */
type Bookkeeping<DM extends GenericDataModel, C> =
  | "status"
  | "timer"
  | (IsTopLevel<C> extends true ? keyof StateUnion<DM, C> : never);
/** A state's own data: what an effect returns to enter it. */
export type DataOf<DM extends GenericDataModel, C, K> = Expand<
  Omit<MemberOf<StateUnion<DM, C>, K>, Bookkeeping<DM, C>>
>;
type IsEmpty<T> = [keyof T] extends [never] ? true : false;

/** The row while the machine is in state K (or one of the states K). */
export type RowIn<DM extends GenericDataModel, C, K> = K extends unknown
  ? IsTopLevel<C> extends true
    ? MemberOf<Doc<DM, TableOf<C>>, K>
    : Expand<
        Omit<Doc<DM, TableOf<C>>, FieldOf<C>> & {
          [P in FieldOf<C>]: MemberOf<StateUnion<DM, C>, K>;
        }
      >
  : never;

// ------------------------------------------------------------------ Events

type ReceivesOf<C> = C extends { receives: infer R } ? R : {};
type GuardsOf<C> = C extends { guards: infer G } ? G : {};
type EffectsOf<C> = C extends { effects: infer E } ? E : {};
type GroupsOf<C> = C extends { groups: infer G } ? G : {};
type EventsOf<C> = C extends { events: infer E } ? E : {};

/** The events callers can send, e.g. `{ type: "CREATE" } | { type: "EDIT"; prompt: string }`. */
export type CallerEventOf<C> = {
  [K in keyof EventsOf<C> & string]: Expand<
    { type: K } & (EventsOf<C>[K] extends PropertyValidators
      ? ObjectType<EventsOf<C>[K]>
      : {})
  >;
}[keyof EventsOf<C> & string];
/** Every event a transition can be on: callers' and other machines'. */
export type EventOf<C> =
  | CallerEventOf<C>
  | { [K in keyof ReceivesOf<C> & string]: { type: K } }[keyof ReceivesOf<C> & string];

// Which states and events name a guard or an effect, so its implementation
// gets the row narrowed to those states and the event narrowed to those events.
type Flat<T> = T extends readonly (infer U)[] ? U : T;
type OnOf<R> = R extends { on: infer On } ? On : {};
type AfterOf<R> = R extends { after: infer A } ? A : never;
type Names<T, Key extends string> = T extends { [P in Key]: infer N }
  ? N extends readonly (infer U)[]
    ? U
    : N
  : never;
type EventsNaming<R, Key extends string, Name> =
  | {
      [E in keyof OnOf<R>]: Name extends Names<Flat<OnOf<R>[E]>, Key> ? E : never;
    }[keyof OnOf<R>]
  | (Name extends Names<AfterOf<R>, Key> ? typeof TIMER_EVENT : never);
type StatesNaming<C, Key extends string, Name> =
  | {
      [K in keyof StatesRules<C>]: [EventsNaming<StatesRules<C>[K], Key, Name>] extends [never]
        ? never
        : K;
    }[keyof StatesRules<C>]
  | {
      [Gp in keyof GroupsOf<C>]: [EventsNaming<GroupsOf<C>[Gp], Key, Name>] extends [never]
        ? never
        : GroupStates<GroupsOf<C>[Gp]>;
    }[keyof GroupsOf<C>];
type EventsUsing<C, Key extends string, Name> =
  | { [K in keyof StatesRules<C>]: EventsNaming<StatesRules<C>[K], Key, Name> }[keyof StatesRules<C>]
  | { [Gp in keyof GroupsOf<C>]: EventsNaming<GroupsOf<C>[Gp], Key, Name> }[keyof GroupsOf<C>];
type StatesRules<C> = C extends { states: infer S } ? S : {};
type GroupStates<G> = G extends { states: readonly (infer S)[] } ? S : never;
type EventNamed<C, N> = N extends typeof TIMER_EVENT
  ? TimerEvent
  : Extract<EventOf<C>, { type: N }>;

// ----------------------------------------------------------- Implementations

export type Actor = { id: string; roles?: readonly string[] };
/** For an event a link delivered: the machine and row that sent it. */
export type Sender = { machine: string; id: string };

type StepArgs<DM extends GenericDataModel, C, From, Event> = {
  id: GenericId<TableOf<C>>;
  /** Already read to find the state, so it costs nothing extra. */
  row: RowIn<DM, C, From>;
  /** The state's member, narrowed: `state.building` while building. */
  state: MemberOf<StateUnion<DM, C>, From>;
  event: Event;
  actor: Actor | undefined;
  sender: Sender | undefined;
};

export type GuardFn<DM extends GenericDataModel, C, Name> = (
  // Read-only: a QueryCtx type, and a db with no write methods at runtime.
  ctx: GenericQueryCtx<DM>,
  args: StepArgs<
    DM,
    C,
    StatesNaming<C, "guard", Name>,
    EventNamed<C, EventsUsing<C, "guard", Name>>
  >,
) => boolean | Promise<boolean>;

type ReturnsOf<C, Name> = EffectsOf<C>[Name & keyof EffectsOf<C>] extends {
  returns: infer R;
}
  ? R
  : never;
/** The next state's data. A state with no data takes nothing. */
export type EffectResult<DM extends GenericDataModel, C, K> =
  IsEmpty<DataOf<DM, C, K>> extends true ? void : DataOf<DM, C, K>;

export type EffectFn<DM extends GenericDataModel, C, Name> = (
  ctx: GenericMutationCtx<DM>,
  args: StepArgs<
    DM,
    C,
    StatesNaming<C, "effect", Name>,
    EventNamed<C, EventsUsing<C, "effect", Name>>
  > & { to: ReturnsOf<C, Name> },
) => Promise<EffectResult<DM, C, ReturnsOf<C, Name>>>;

export type Implementation<DM extends GenericDataModel, C> = ([
  keyof GuardsOf<C>,
] extends [never]
  ? { guards?: {} }
  : { guards: { [K in keyof GuardsOf<C>]: GuardFn<DM, C, K> } }) &
  ([keyof EffectsOf<C>] extends [never]
    ? { effects?: {} }
    : { effects: { [K in keyof EffectsOf<C>]: EffectFn<DM, C, K> } }) & {
    /**
     * One row per step in the machineHistory component, which are also the
     * receipts for request IDs. Needs `rev`. Without history, a retry runs again.
     */
    history?: {
      /** Payload fields worth keeping. Nothing is kept unless you say so. */
      record?: (event: EventOf<C>) => Record<string, Value> | undefined;
      /** Keep the last N rows per row (and so N receipts). Default: all. */
      keep?: number;
    };
    timers?: { maxAttempts?: number; backoffMs?: number };
  };

// ------------------------------------------------- Checking the rules' types

// `defineMachine` infers the rules as one literal type, C, then checks C
// against this mirror of itself, built from the schema's types. Where
// something's wrong, the mirror holds a sentence saying what, so the error
// lands on that property and reads like a reason: "refund returns failed's
// data, not ready's". (A conflicting literal there instead would collapse
// the whole intersection to `never`, with a useless message.)
type GuardName<C> = keyof GuardsOf<C> & string;
type EventName<C> = (keyof EventsOf<C> | keyof ReceivesOf<C>) & string;
type TransitionKey = keyof TransitionRule | "ms";
type ToOf<X> = X extends { to: infer P } ? P : never;
type FirstProblem<Problems extends unknown[]> = Problems extends [infer Head, ...infer Rest]
  ? [Head] extends [never]
    ? FirstProblem<Rest>
    : Head
  : never;
type OrFine<Problem> = [Problem] extends [never] ? unknown : Problem;

type PathIn<DM extends GenericDataModel, C, From> =
  IsTopLevel<C> extends true
    ? keyof RowIn<DM, C, From> & string
    :
        | (Exclude<keyof Doc<DM, TableOf<C>>, FieldOf<C>> & string)
        | `${FieldOf<C>}.${keyof MemberOf<StateUnion<DM, C>, From> & string}`;

type ExtraKeyProblem<T> = [Exclude<keyof T, TransitionKey>] extends [never]
  ? never
  : `${Exclude<keyof T, TransitionKey> & string} isn't a transition option`;
type GuardProblem<C, T> = T extends { guard: infer G }
  ? [Exclude<Flat<G>, GuardName<C>>] extends [never]
    ? never
    : `guard ${Exclude<Flat<G>, GuardName<C>> & string} isn't declared in guards`
  : never;
type EffectFor<C, E, Target> = E extends keyof EffectsOf<C>
  ? EffectsOf<C>[E] extends { returns: Target }
    ? never
    : `${E & string} returns ${ReturnsOf<C, E> & string}'s data, not ${Target & string}'s`
  : `effect ${E & string} isn't declared in effects`;
type EffectProblem<DM extends GenericDataModel, C, From, T, CanStay> = T extends {
  to: infer To;
}
  ? To extends StatesOf<DM, C>
    ? T extends { effect: infer E }
      ? EffectFor<C, E, To>
      : IsEmpty<DataOf<DM, C, To>> extends true
        ? never
        : `${To & string} has data, so this needs an effect that returns it`
    : `${To & string} isn't a state in the schema's union`
  : CanStay extends true
    ? T extends { effect: infer E }
      ? EffectFor<C, E, From>
      : never
    : "this needs a `to`";
type SendsProblem<DM extends GenericDataModel, C, From, T> = T extends { sends: infer S }
  ? [Exclude<ToOf<Flat<S>>, PathIn<DM, C, From>>] extends [never]
    ? never
    : `sends via ${Exclude<ToOf<Flat<S>>, PathIn<DM, C, From>> & string}, which isn't a field here`
  : never;

type TransitionCheck<DM extends GenericDataModel, C, From, T, CanStay> = OrFine<
  FirstProblem<
    [
      ExtraKeyProblem<T>,
      EffectProblem<DM, C, From, T, CanStay>,
      GuardProblem<C, T>,
      SendsProblem<DM, C, From, T>,
    ]
  >
>;

type OnCheck<DM extends GenericDataModel, C, From, On, CanStay> = {
  [E in keyof On]: E extends EventName<C>
    ? On[E] extends readonly unknown[]
      ? { [I in keyof On[E]]: TransitionCheck<DM, C, From, On[E][I], CanStay> }
      : TransitionCheck<DM, C, From, On[E], CanStay>
    : "not an event this machine declares";
};

type StateCheck<DM extends GenericDataModel, C, K, R> = {
  on?: OnCheck<DM, C, K, OnOf<R>, true>;
} & (K extends TimedStates<StateUnion<DM, C>>
  ? // A timer always moves on: the member needs its timer while it stays.
    { after: TransitionCheck<DM, C, K, AfterOf<R>, false> & { ms: number } }
  : { after?: "add `timer: machineTimer` to this state's member in the schema" });

type GroupCheck<DM extends GenericDataModel, C, G> = {
  states: readonly StatesOf<DM, C>[];
  // A group's transitions need a `to`: staying put means a different data
  // shape in each of its states.
  on?: OnCheck<DM, C, GroupStates<G>, OnOf<G>, false>;
};

type FieldsWith<DM extends GenericDataModel, T, Shape> = {
  [F in keyof Doc<DM, T>]: Doc<DM, T>[F] extends Shape ? F : never;
}[keyof Doc<DM, T>] &
  string;
// For a string-valued option the reason is an object: two different string
// literals would intersect to never, and the message with them.
type Is<X, Allowed, Problem extends string> = [X] extends [Allowed]
  ? unknown
  : { problem: Problem };

export type Validate<DM extends GenericDataModel, C> = {
  table: Is<TableOf<C>, TableNamesInDataModel<DM>, "not a table in the schema">;
  field?: Is<FieldOf<C>, FieldsWith<DM, TableOf<C>, { status: string }>, "not a union field (with `status`) on this table">;
  rev?: Is<RevOf<C>, FieldsWith<DM, TableOf<C>, number>, "not a number field on this table">;
  initial: Is<InitialOf<C>, StatesOf<DM, C>, "not a state in the schema's union">;
  events: {
    [E in keyof EventsOf<C>]: E extends `$${string}`
      ? "names starting with $ are reserved"
      : PropertyValidators;
  };
  effects?: {
    [E in keyof EffectsOf<C>]: {
      returns: Is<ReturnsOf<C, E>, StatesOf<DM, C>, "not a state in the schema's union">;
    };
  };
  groups?: { [Gp in keyof GroupsOf<C>]: GroupCheck<DM, C, GroupsOf<C>[Gp]> };
  // Every state in the union, and nothing else.
  states: {
    [K in StatesOf<DM, C>]: StateCheck<DM, C, K, StatesRules<C>[K & keyof StatesRules<C>]>;
  } & {
    [K in Exclude<keyof StatesRules<C>, StatesOf<DM, C>>]: "not a state in the schema's union";
  };
};

// ------------------------------------------------------------- The manifest

/** Read straight off the rules and the schema's validator. Nothing is probed. */
export type Manifest = {
  id: string;
  name: string;
  description?: string;
  version: string;
  table: string;
  /** The union field, or null when the row is the union. */
  field: string | null;
  initial: string;
  states: {
    id: string;
    label: string;
    description?: string;
    final: boolean;
    timed: boolean;
    /** The member's own data fields, from the validator. */
    data: string[];
  }[];
  groups: { id: string; label: string; description?: string; states: string[] }[];
  receives: { event: string; from: string }[];
  transitions: {
    /** A state, or a group whose every state has it. */
    source: string;
    sourceKind: "state" | "group";
    event: string;
    kind: "event" | "received" | "delayed";
    /** null: stays put. */
    to: string | null;
    guards: { name: string; description?: string }[];
    effect?: { name: string; description?: string };
    sends: SendRule[];
    starts: string[];
    label?: string;
    note?: string;
    description?: string;
    delayMs?: number;
  }[];
};

// -------------------------------------------------------------- Results

export type SendOptions = {
  /** Retrying with the same id returns the first result instead of running twice. */
  requestId?: string;
  /** The rev the caller last saw. A different rev returns `conflict`. Needs `rev`. */
  expectedRev?: number;
  actor?: Actor;
};

export type Sent = { machine: string; id: string; event: string; to: string };

export type SendResult<S extends string = string> =
  | {
      status: "transitioned";
      from: S;
      to: S;
      rev?: number;
      effect?: string;
      /** What the declared links delivered, in order. */
      sent: Sent[];
    }
  | { status: "duplicate"; rev: number; from: S; to: S }
  | {
      status: "rejected";
      code: "not_accepted" | "guard_blocked";
      reasons: string[];
      rev?: number;
    }
  | { status: "conflict"; rev: number };

export type TimerResult =
  | SendResult
  | { status: "stale_timer" }
  | { status: "timer_retrying"; attempt: number; error: string }
  | { status: "timer_stuck"; attempt: number; error: string };

export type NextStep<E extends string = string, S extends string = string> = {
  event: E;
  label?: string;
  /** Where it would go; null: stays put. */
  to: S | null;
  allowed: true | false | "needs_input";
  code?: "not_accepted" | "guard_blocked";
  reasons: string[];
};

export type Inspection<E extends string = string, S extends string = string> = {
  status: S;
  label: string;
  rev?: number;
  version: string;
  timer?: {
    dueAt: number;
    to: S | null;
    label?: string;
    attempt: number;
    lastError?: string;
    stuck?: boolean;
  };
  /** One entry per caller event, so every button has an answer. */
  events: NextStep<E, S>[];
};

export type ErrorCode =
  | "SUBJECT_MISSING"
  | "INVALID_EVENT"
  | "REQUEST_ID_REUSED"
  | "NO_REV"
  | "UNKNOWN_STATE"
  | "UNKNOWN_MACHINE"
  | "LINK_TARGET_MISSING"
  | "LINK_REJECTED"
  | "LINK_LOOP"
  | "UNDECLARED_START"
  | "UNDECLARED_SEND"
  | "BAD_EFFECT_DATA"
  | "STATE_WRITE_OUTSIDE_MACHINE";

export function fail(code: ErrorCode, message: string): never {
  throw new ConvexError({ code, message });
}

// ----------------------------------------------------------------- Machine

type CreateFields<DM extends GenericDataModel, C> =
  IsTopLevel<C> extends true
    ? Expand<
        Omit<
          WithoutSystemFields<MemberOf<Doc<DM, TableOf<C>>, InitialOf<C>>>,
          Exclude<Bookkeeping<DM, C>, keyof StateUnion<DM, C>> | keyof DataOf<DM, C, InitialOf<C>> | "status" | RevOf<C>
        >
      >
    : // Every machine field on the row is left out: each machine starts its own.
      Expand<
        Omit<
          WithoutSystemFields<Doc<DM, TableOf<C>>>,
          FieldOf<C> | RevOf<C> | FieldsWith<DM, TableOf<C>, { status: string }>
        >
      >;
type InitialOf<C> = C extends { initial: infer I } ? I : never;

/** A mutation's ctx, with its own db or a guarded one (guardWrites). */
export type StepCtx<DM extends GenericDataModel> = Omit<GenericMutationCtx<DM>, "db"> & { db: object };
export type ReadCtx<DM extends GenericDataModel> = Omit<GenericQueryCtx<DM>, "db"> & { db: object };

export type Machine<DM extends GenericDataModel, C> = {
  readonly id: C extends { id: infer Id } ? Id : string;
  readonly table: TableOf<C>;
  readonly field: FieldOf<C> | undefined;
  readonly rev: RevOf<C> | undefined;
  readonly rules: Rules;
  /** Every status in the union, in schema order. */
  readonly states: readonly StatesOf<DM, C>[];
  readonly manifest: Manifest;
  /** A hash of the rules and the states' validators. No manual bumps. */
  readonly version: string;
  /** `v.union(v.object({ type: v.literal("CREATE") }), ...)`: the caller events. */
  readonly eventValidator: Validator<CallerEventOf<C>, "required", string>;
  /** The row's state: its union field's value, or the row. */
  stateOf(row: Doc<DM, TableOf<C>>): StateUnion<DM, C>;
  /** Inserts a row in the initial state. Inside another machine's step, that step must declare `starts`. */
  create(
    ctx: StepCtx<DM>,
    fields: CreateFields<DM, C>,
    ...data: IsEmpty<DataOf<DM, C, InitialOf<C>>> extends true
      ? []
      : [DataOf<DM, C, InitialOf<C>>]
  ): Promise<GenericId<TableOf<C>>>;
  send(
    ctx: StepCtx<DM>,
    id: GenericId<TableOf<C>>,
    event: CallerEventOf<C>,
    options?: SendOptions,
  ): Promise<SendResult<StatesOf<DM, C>>>;
  inspect(
    ctx: ReadCtx<DM>,
    id: GenericId<TableOf<C>>,
    options?: { candidates?: CallerEventOf<C>[]; actor?: Actor },
  ): Promise<Inspection<keyof EventsOf<C> & string, StatesOf<DM, C>> | null>;
  /** The code behind each name. Tests can spy on one effect here instead of adding knobs. */
  readonly implementation: Implementation<DM, C>;
  /** Type-only. */
  readonly "~types": { rules: C; state: StateUnion<DM, C>; status: StatesOf<DM, C> };
};

export type MachineRules<DM extends GenericDataModel, C> = {
  readonly id: string;
  readonly rules: Rules;
  readonly manifest: Manifest;
  /** Binds the code behind each named guard and effect. */
  implement(implementation: Implementation<DM, C>): Machine<DM, C>;
};

// The runtime's loose view of any machine.
type Loose = Record<string, unknown>;
type Runtime = {
  id: string;
  table: string;
  field: string | undefined;
  rev: string | undefined;
  manifest: Manifest;
  /** Fields a write may not change outside a step (null: the whole row is the union). */
  owned: { field: string | undefined; rev: string | undefined; common: string[] };
  receive(
    ctx: GenericMutationCtx<GenericDataModel>,
    id: string,
    event: { type: string },
    link: { sender: Sender; chain: string[] },
  ): Promise<SendResult>;
  deliverTimer(ctx: GenericMutationCtx<GenericDataModel>, args: TimerArgs): Promise<TimerResult>;
};

// --------------------------------------------------------- Schema reading

type AnyValidator = {
  kind: string;
  isOptional: "optional" | "required";
  fields?: Record<string, AnyValidator>;
  members?: AnyValidator[];
  value?: unknown;
  json: unknown;
};

type Shape = {
  /** Every status, in the union's order. */
  states: string[];
  members: Map<string, { data: string[]; timed: boolean; json: unknown }>;
  /** Row unions only: the fields every member has, which the app owns. */
  common: string[];
};

function readShape(schema: GenericSchema, rules: Rules): Shape {
  const where = rules.field ? `${rules.table}.${rules.field}` : rules.table;
  const table = (schema.tables as Record<string, { validator: AnyValidator } | undefined>)[
    rules.table
  ];
  if (!table) throw new Error(`defineMachine("${rules.id}"): no table "${rules.table}" in the schema.`);
  const union = rules.field ? table.validator.fields?.[rules.field] : table.validator;
  if (!union || union.kind !== "union" || union.isOptional === "optional")
    throw new Error(
      `defineMachine("${rules.id}"): ${where} must be a required v.union of v.object states.`,
    );
  const members = new Map<string, { data: string[]; timed: boolean; json: unknown }>();
  const keySets: string[][] = [];
  for (const member of union.members ?? []) {
    const status = member.fields?.status;
    if (member.kind !== "object" || status?.kind !== "literal" || typeof status.value !== "string")
      throw new Error(
        `defineMachine("${rules.id}"): every member of ${where} needs \`status: v.literal("...")\`.`,
      );
    keySets.push(Object.keys(member.fields!));
    members.set(status.value, {
      data: [],
      timed: member.fields!.timer !== undefined,
      json: member.json,
    });
  }
  const common = rules.field
    ? []
    : keySets[0].filter((key) => key !== "status" && keySets.every((keys) => keys.includes(key)));
  for (const [index, status] of [...members.keys()].entries())
    members.get(status)!.data = keySets[index].filter(
      (key) => key !== "status" && key !== "timer" && !common.includes(key),
    );
  return { states: [...members.keys()], members, common };
}

// ----------------------------------------------------------------- Helpers

const asList = <T>(value: T | readonly T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? [...(value as T[])] : [value as T];

function transitionsOf(on: OnRules | undefined): [string, TransitionRule][] {
  const list: [string, TransitionRule][] = [];
  for (const [event, entry] of Object.entries(on ?? {}))
    for (const item of asList<TransitionRule>(entry)) list.push([event, item]);
  return list;
}

/** cyrb53: a small, fast, stable string hash. Enough to tell versions apart. */
export function hash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** JSON with sorted keys, so equal values always print the same. */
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

const withoutUndefined = <O extends Loose>(value: O) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as O;

function readPath(row: Loose, path: string): unknown {
  let at: unknown = row;
  for (const part of path.split(".")) at = (at as Loose | undefined)?.[part];
  return at;
}

// The library writes through the raw db. A guarded db (guardWrites) keeps it
// here, so steps inside a guarded mutation can still write the state.
const RAW_DB = Symbol.for("convex-native-v2.rawDb");
type AnyDb = GenericDatabaseWriter<GenericDataModel>;
const rawDb = (ctx: { db: unknown }): AnyDb =>
  ((ctx.db as Loose)[RAW_DB as unknown as string] as AnyDb | undefined) ?? (ctx.db as AnyDb);

// The steps running in this transaction, innermost last, keyed by its raw
// db. `create` and `send` read it to refuse links that aren't declared.
type ActiveStep = { machine: string; event: string; starts: string[] };
const activeSteps = new WeakMap<object, ActiveStep[]>();
function stepsOf(db: AnyDb): ActiveStep[] {
  let list = activeSteps.get(db);
  if (!list) activeSteps.set(db, (list = []));
  return list;
}

// Guards see a QueryCtx at the type level, and a db with no write methods at
// runtime, so a guard can't write even by accident.
function readOnly(ctx: GenericQueryCtx<GenericDataModel>, db: AnyDb) {
  return {
    db: {
      get: db.get.bind(db),
      query: db.query.bind(db),
      normalizeId: db.normalizeId.bind(db),
      system: db.system,
    },
    auth: ctx.auth,
    runQuery: ctx.runQuery?.bind(ctx),
  } as unknown as GenericQueryCtx<GenericDataModel>;
}

// Cancelling a job that already ran throws in Convex, so check first.
async function cancelIfPending(
  ctx: GenericMutationCtx<GenericDataModel>,
  job: GenericId<"_scheduled_functions">,
) {
  const scheduled = await ctx.db.system.get("_scheduled_functions", job);
  if (scheduled?.state.kind === "pending") await ctx.scheduler.cancel(scheduled._id);
}

// ------------------------------------------------------ The write guard

/** Which fields of each table belong to a machine. */
type Ownership = Map<string, Runtime["owned"][]>;

function ownedKeys(owned: Runtime["owned"], doc: Loose): string[] {
  const keys = owned.field ? [owned.field] : Object.keys(doc).filter(
    (key) => !owned.common.includes(key) && !key.startsWith("_"),
  );
  return owned.rev ? [...keys, owned.rev] : keys;
}

function changedOwned(owned: Runtime["owned"][], before: Loose, after: Loose): string[] {
  const changed = new Set<string>();
  for (const spec of owned)
    for (const key of new Set([...ownedKeys(spec, before), ...ownedKeys(spec, after)]))
      if (key in after && canonical(before[key]) !== canonical(after[key])) changed.add(key);
  return [...changed];
}

function guardDb(db: AnyDb, ownership: () => Ownership): AnyDb {
  const tableOf = (id: string) => {
    for (const table of ownership().keys())
      if (db.normalizeId(table as never, id) !== null) return table;
    return null;
  };
  const refuse = (table: string, keys: string[]): never => {
    const owners = ownership().get(table)!.map((spec) => spec.field ?? "the row");
    fail(
      "STATE_WRITE_OUTSIDE_MACHINE",
      `${table}: ${keys.join(", ")} belong${keys.length === 1 ? "s" : ""} to a machine (${owners.join(", ")}). Change ${keys.length === 1 ? "it" : "them"} with the machine's send() or create(), not db writes.`,
    );
  };
  // Both forms: (table, id, value) and the older (id, value).
  const split = (args: unknown[]) =>
    args.length === 3
      ? { table: args[0] as string, id: args[1] as string, value: args[2] as Loose }
      : { table: tableOf(args[0] as string), id: args[0] as string, value: args[1] as Loose };
  return {
    [RAW_DB]: db,
    get: db.get.bind(db),
    query: db.query.bind(db),
    normalizeId: db.normalizeId.bind(db),
    system: db.system,
    delete: db.delete.bind(db),
    async insert(table: string, value: Loose) {
      const owned = ownership().get(table);
      if (owned) refuse(table, owned.flatMap((spec) => ownedKeys(spec, value)));
      return await db.insert(table as never, value as never);
    },
    async patch(...args: unknown[]) {
      const { table, id, value } = split(args);
      const owned = table ? ownership().get(table) : undefined;
      if (owned) {
        const before = ((await db.get(table as never, id as never)) ?? {}) as Loose;
        const changed = changedOwned(owned, before, value);
        if (changed.length) refuse(table!, changed);
      }
      return await (db.patch as (...rest: unknown[]) => Promise<void>)(...args);
    },
    async replace(...args: unknown[]) {
      const { table, id, value } = split(args);
      const owned = table ? ownership().get(table) : undefined;
      if (owned) {
        const before = ((await db.get(table as never, id as never)) ?? {}) as Loose;
        // A replace that leaves out an owned field drops it, which is a change too.
        const after = { ...Object.fromEntries(Object.keys(before).map((key) => [key, undefined])), ...value };
        const changed = changedOwned(owned, before, after);
        if (changed.length) refuse(table!, changed);
      }
      return await (db.replace as (...rest: unknown[]) => Promise<void>)(...args);
    },
  } as unknown as AnyDb;
}

/** Fields a machine owns: its state field and rev, or (row unions) everything but the shared fields. */
type OwnedFields<DM extends GenericDataModel, M> =
  M extends Machine<DM, infer C>
    ? IsTopLevel<C> extends true
      ?
          | Exclude<AllKeys<Doc<DM, TableOf<C>>>, keyof Doc<DM, TableOf<C>>>
          | "status"
          | RevOf<C>
      : FieldOf<C> | RevOf<C>
    : never;
type AllKeys<U> = U extends unknown ? keyof U : never;
type OwnedBy<DM extends GenericDataModel, Ms extends readonly unknown[]> = {
  [T in TableNamesInDataModel<DM>]: {
    [I in keyof Ms]: Ms[I] extends Machine<DM, infer C>
      ? TableOf<C> extends T
        ? OwnedFields<DM, Ms[I]>
        : never
      : never;
  }[number];
};

/**
 * `ctx.db` for app mutations: writing a machine's fields is a compile error,
 * and (for code that gets past the types) a runtime error.
 */
export type GuardedDatabaseWriter<
  DM extends GenericDataModel,
  Owned extends Record<string, string>,
> = Omit<GenericDatabaseWriter<DM>, "insert" | "patch" | "replace"> & {
  insert<T extends TableNamesInDataModel<DM>>(
    table: [Owned[T]] extends [never] ? T : `${T} rows are created by their machine's create()`,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<GenericId<T>>;
  patch<T extends TableNamesInDataModel<DM>>(
    table: T,
    id: GenericId<T>,
    value: Partial<Omit<DocumentByName<DM, T>, "_id" | "_creationTime" | Owned[T]>> & {
      [K in Owned[T]]?: `${K & string} belongs to a machine: use its send()`;
    },
  ): Promise<void>;
  replace<T extends TableNamesInDataModel<DM>>(
    table: [Owned[T]] extends [never] ? T : `${T} rows hold machine state: patch the app's fields instead`,
    id: GenericId<T>,
    value: WithoutSystemFields<DocumentByName<DM, T>>,
  ): Promise<void>;
};

// ------------------------------------------------------------- The factory

type GenericSchema = SchemaDefinition<any, boolean>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type HistoryComponent = ComponentApi;

/**
 * Binds the library to the app's schema, once (convex/machines.ts):
 * `export const { defineMachine, guardWrites, timer } = machinesFor(schema, {...})`.
 */
export function machinesFor<Schema extends GenericSchema>(
  schema: Schema,
  options: {
    /** The machineHistory component, for history and request receipts. */
    history?: HistoryComponent;
    /** The path of the app's timer mutation, e.g. "timers:fire" (a string, so no type cycle). */
    timers?: string;
  } = {},
) {
  type DM = DataModelFromSchemaDefinition<Schema>;
  type Ctx = GenericMutationCtx<GenericDataModel>;
  type QCtx = GenericQueryCtx<GenericDataModel>;

  const registry = new Map<string, Runtime>();
  const timerRef = options.timers
    ? makeFunctionReference<"mutation", TimerArgs>(options.timers)
    : undefined;
  const ownership = (): Ownership => {
    const map: Ownership = new Map();
    for (const machine of registry.values())
      map.set(machine.table, [...(map.get(machine.table) ?? []), machine.owned]);
    return map;
  };
  const guarded = <X extends { db: unknown }>(ctx: X): X => {
    const db = rawDb(ctx);
    return { ...ctx, db: guardDb(db, ownership) };
  };

  function defineMachine<const C extends Rules>(
    rules: C & NoInfer<Validate<DM, C>>,
  ): MachineRules<DM, C> {
    const shape = readShape(schema, rules);
    check(rules, shape);
    const manifest = buildManifest(rules, shape);
    return {
      id: rules.id,
      rules,
      manifest,
      implement: (implementation) =>
        build<C>(rules, shape, manifest, implementation as unknown as LooseImplementation),
    };
  }

  type LooseImplementation = {
    guards?: Record<string, (ctx: QCtx, args: unknown) => boolean | Promise<boolean>>;
    effects?: Record<string, (ctx: Ctx, args: unknown) => Promise<Loose | void>>;
    history?: { record?: (event: never) => Record<string, Value> | undefined; keep?: number };
    timers?: { maxAttempts?: number; backoffMs?: number };
  };

  function build<C>(
    rules: Rules,
    shape: Shape,
    manifest: Manifest,
    implementation: LooseImplementation,
  ): Machine<DM, C> {
    type Event = { type: string; [key: string]: unknown };
    const { table, field } = rules;
    const revField = rules.rev;
    const history = implementation.history;
    const component = options.history;
    const maxAttempts = implementation.timers?.maxAttempts ?? 5;
    const backoffMs = implementation.timers?.backoffMs ?? 1_000;
    const guards = implementation.guards ?? {};
    const effects = implementation.effects ?? {};
    if (history && (!revField || !component))
      throw new Error(
        `implement("${rules.id}"): history needs \`rev\` on the machine and the machineHistory component in machinesFor.`,
      );
    if (shape.states.some((status) => shape.members.get(status)!.timed) && !timerRef)
      throw new Error(`implement("${rules.id}"): the machine has timers, so pass \`timers\` to machinesFor.`);
    for (const name of Object.keys(rules.guards ?? {}))
      if (!guards[name]) throw new Error(`implement("${rules.id}"): guard "${name}" has no code.`);
    for (const name of Object.keys(rules.effects ?? {}))
      if (!effects[name]) throw new Error(`implement("${rules.id}"): effect "${name}" has no code.`);

    const stateRule = (status: string): StateRule => {
      const rule = rules.states[status];
      if (!rule)
        fail("UNKNOWN_STATE", `${rules.id} has no state "${status}". Was it removed while rows were in it?`);
      return rule;
    };
    const label = (status: string) => rules.states[status]?.label ?? status;
    const groupsOf = (status: string) =>
      Object.values(rules.groups ?? {}).filter((group) => group.states.includes(status));
    const stateOf = (row: Loose): Loose & { status: string; timer?: MachineTimer } =>
      (field ? row[field] : row) as Loose & { status: string; timer?: MachineTimer };
    const dataOf = (state: Loose) => {
      const keys = shape.members.get(state.status as string)?.data ?? [];
      return Object.fromEntries(keys.filter((key) => key in state).map((key) => [key, state[key]]));
    };

    // The state's own transition first, then its groups', in declaration order.
    function candidates(status: string, type: string): TransitionRule[] {
      if (type === TIMER_EVENT) return asList(stateRule(status).after);
      const own = stateRule(status).on?.[type];
      if (own) return asList<TransitionRule>(own);
      for (const group of groupsOf(status)) {
        const entry = group.on?.[type];
        if (entry) return asList<TransitionRule>(entry);
      }
      return [];
    }
    const eventLabel = (type: string) => {
      for (const rule of [...Object.values(rules.states), ...Object.values(rules.groups ?? {})])
        for (const [event, transition] of transitionsOf(rule.on))
          if (event === type && transition.label) return transition.label;
      return type;
    };
    // "Edit it" isn't possible while Building. It's possible from Ready.
    function notAccepted(status: string, type: string): string {
      if (stateRule(status).final) return `${label(status)} is final. Nothing more can happen.`;
      const from = shape.states.filter((other) => candidates(other, type).length);
      return from.length
        ? `"${eventLabel(type)}" isn't possible while ${label(status)}. It's possible from ${from.map(label).join(", ")}.`
        : `"${eventLabel(type)}" isn't possible in this machine.`;
    }

    type Decision =
      | { ok: true; transition: TransitionRule }
      | { ok: "needs_input" }
      | { ok: false; code: "not_accepted" | "guard_blocked"; reasons: string[] };

    /**
     * The decision, with no writes. Guards are awaited one at a time, in
     * order, and stop at the first that fails, so the read set is only what
     * the chosen path needed.
     */
    async function decide(
      ctx: QCtx,
      db: AnyDb,
      id: string,
      row: Loose,
      event: Event,
      actor: Actor | undefined,
      sender: Sender | undefined,
      payloadKnown: boolean,
    ): Promise<Decision> {
      const state = stateOf(row);
      const list = stateRule(state.status).final ? [] : candidates(state.status, event.type);
      if (!list.length)
        return { ok: false, code: "not_accepted", reasons: [notAccepted(state.status, event.type)] };
      const reasons: string[] = [];
      const reader = readOnly(ctx, db);
      for (const transition of list) {
        let blockedBy: string | null = null;
        for (const name of asList(transition.guard)) {
          if (!payloadKnown && rules.guards?.[name]?.needsPayload) return { ok: "needs_input" };
          if (!(await guards[name](reader, { id, row, state, event, actor, sender }))) {
            blockedBy = name;
            break;
          }
        }
        if (blockedBy === null) return { ok: true, transition };
        reasons.push(rules.guards?.[blockedBy]?.description ?? `"${blockedBy}" is not met.`);
      }
      return { ok: false, code: "guard_blocked", reasons: [...new Set(reasons)] };
    }

    async function arm(ctx: Ctx, id: string, status: string): Promise<MachineTimer> {
      const after = stateRule(status).after!;
      const dueAt = Date.now() + after.ms;
      const job = await ctx.scheduler.runAfter(after.ms, timerRef!, {
        machine: rules.id,
        id,
        dueAt,
        attempt: 0,
      });
      return { job, dueAt, attempt: 0 };
    }

    // Writes the state (and rev). A field union is one patch; a row union is
    // a replace that keeps the shared fields and drops the old state's own.
    async function write(db: AnyDb, id: string, fresh: Loose, next: Loose, rev: number | undefined) {
      const revPart = revField && rev !== undefined ? { [revField]: rev } : {};
      if (field) {
        await db.patch(table as never, id as never, { [field]: withoutUndefined(next), ...revPart } as never);
        return;
      }
      const common = Object.fromEntries(
        shape.common.filter((key) => key in fresh).map((key) => [key, fresh[key]]),
      );
      await db.replace(table as never, id as never, withoutUndefined({ ...common, ...next, ...revPart }) as never);
    }

    type Link = { sender: Sender; chain: string[] };

    async function apply(
      ctx: Ctx,
      id: string,
      event: Event,
      sendOptions: SendOptions,
      link: Link | undefined,
      firing: boolean,
    ): Promise<SendResult> {
      const db = rawDb(ctx);
      const row = (await db.get(table as never, id as never)) as Loose | null;
      if (!row) fail("SUBJECT_MISSING", `No ${table} row ${id}.`);
      const state = stateOf(row);
      const rev = revField ? (row[revField] as number) : undefined;
      const payloadHash = hash(canonical(event));

      // Receipts: a retry with the same request id returns the first result.
      // The component's query runs in this transaction, so a retry racing the
      // first send conflicts with it, runs again, and finds the receipt.
      if (sendOptions.requestId && history && component) {
        const receipt = await ctx.runQuery(component.lib.receipt, {
          machine: rules.id,
          subject: id,
          requestId: sendOptions.requestId,
        });
        if (receipt) {
          if (receipt.payloadHash !== payloadHash)
            fail("REQUEST_ID_REUSED", `Request ${sendOptions.requestId} was already used with a different event.`);
          return { status: "duplicate", rev: receipt.rev, from: receipt.from, to: receipt.to };
        }
      }
      if (sendOptions.expectedRev !== undefined) {
        if (rev === undefined) fail("NO_REV", `${rules.id} has no \`rev\`, so it can't check expectedRev.`);
        if (sendOptions.expectedRev !== rev) return { status: "conflict", rev };
      }

      const decision = await decide(ctx, db, id, row, event, sendOptions.actor, link?.sender, true);
      if (decision.ok !== true)
        return {
          status: "rejected",
          code: decision.ok === false ? decision.code : "guard_blocked",
          reasons: decision.ok === false ? decision.reasons : [],
          ...(rev === undefined ? {} : { rev }),
        };

      const transition = decision.transition;
      const from = state.status;
      const to = transition.to ?? from;
      const effectName = transition.effect;

      // The effect runs inside this step's record, so a `create` it calls is
      // checked against `starts`, and a `send` it calls is refused: links are
      // declared, and the library performs them below.
      const steps = stepsOf(db);
      steps.push({ machine: rules.id, event: event.type, starts: asList(transition.starts) });
      let data: Loose | void = undefined;
      try {
        if (effectName)
          data = await effects[effectName](guarded(ctx), {
            id,
            row,
            state,
            event,
            actor: sendOptions.actor,
            sender: link?.sender,
            to,
          });
      } finally {
        steps.pop();
      }

      // Only the target state's own data. On a row union an extra key could
      // be a shared field, and the step would rewrite it by the back door.
      if (data) {
        const allowed = shape.members.get(to)!.data;
        const extra = Object.keys(data).filter((key) => !allowed.includes(key));
        if (extra.length)
          fail(
            "BAD_EFFECT_DATA",
            `${rules.id}'s ${effectName} returned ${extra.join(", ")} for "${to}", whose data is ${allowed.join(", ") || "nothing"}.`,
          );
      }

      // Read again: the effect may have changed the app's own fields.
      const fresh = (await db.get(table as never, id as never)) as Loose | null;
      if (!fresh) fail("SUBJECT_MISSING", `${table} ${id} was deleted by its own step.`);
      let next: Loose;
      if (transition.to !== undefined) {
        // Any step with a `to` exits and enters, even back into the same
        // state, so the old timer goes and the new state's is armed fresh.
        if (state.timer?.job) await cancelIfPending(ctx, state.timer.job);
        const timer = shape.members.get(to)!.timed ? await arm(ctx, id, to) : undefined;
        next = { status: to, ...(data ?? {}), timer };
      } else {
        // Staying put: new data if the effect gave some, and the same timer.
        next = { ...state, ...(data ?? {}), status: from, timer: state.timer };
      }
      const nextRev = rev === undefined ? undefined : rev + 1;
      await write(db, id, fresh, next, nextRev);

      // In the step's transaction, like everything above: if anything throws,
      // before this or after it, the row rolls back too, so there's no
      // receipt and a retry runs the step again.
      if (history && component)
        await ctx.runMutation(
          component.lib.record,
          withoutUndefined({
            machine: rules.id,
            subject: id,
            rev: nextRev!,
            requestId: sendOptions.requestId,
            event: event.type,
            payload: firing || link ? undefined : history.record?.(event as never),
            payloadHash,
            from,
            to,
            effects: effectName ? [effectName] : [],
            actor: link ? `${link.sender.machine}:${link.sender.id}` : sendOptions.actor?.id,
            version: manifest.version,
            keep: history.keep,
          }),
        );

      // The declared links, now this row is saved, so the machine they tell
      // sees its new state. The ID comes from the row before the step (a
      // project's `stage.building` is gone once it's deleted).
      const sent: Sent[] = [];
      const chain = [...(link?.chain ?? []), `${rules.id}:${id}`];
      for (const rule of asList(transition.sends)) {
        const target = registry.get(rule.machine);
        if (!target) fail("UNKNOWN_MACHINE", `${rules.id} sends to "${rule.machine}", which isn't defined.`);
        const targetId = readPath(row, rule.to);
        if (typeof targetId !== "string")
          fail("LINK_TARGET_MISSING", `${rules.id} ${from} -> ${to} sends ${rule.event} to ${rule.machine} via ${rule.to}, which is empty.`);
        if (chain.includes(`${rule.machine}:${targetId}`))
          fail("LINK_LOOP", `${rules.id} ${from} -> ${to} would send ${rule.event} back to ${rule.machine} ${targetId}, which is already in this step.`);
        const result = await target.receive(ctx, targetId, { type: rule.event }, {
          sender: { machine: rules.id, id },
          chain,
        });
        // A declared link the target refuses is a bug in the rules, so the
        // whole step rolls back rather than leaving the two machines apart.
        if (result.status !== "transitioned")
          fail(
            "LINK_REJECTED",
            `${rules.id} ${from} -> ${to} sends ${rule.event} to ${rule.machine}, which refused it${"reasons" in result ? `: ${result.reasons.join(" ")}` : "."}`,
          );
        sent.push({ machine: rule.machine, id: targetId, event: rule.event, to: result.to }, ...result.sent);
      }
      return {
        status: "transitioned",
        from,
        to,
        ...(nextRev === undefined ? {} : { rev: nextRev }),
        ...(effectName ? { effect: effectName } : {}),
        sent,
      };
    }

    const runtime: Runtime = {
      id: rules.id,
      table,
      field,
      rev: revField,
      manifest,
      owned: { field, rev: revField, common: shape.common },
      async receive(ctx, id, event, link) {
        const from = rules.receives?.[event.type]?.from;
        if (from !== link.sender.machine)
          fail("INVALID_EVENT", `${rules.id} doesn't receive "${event.type}" from ${link.sender.machine}.`);
        return await apply(ctx, id, event, { actor: { id: link.sender.machine } }, link, false);
      },
      // Delivery runs the step in a sub-transaction (ctx.runMutation on the
      // timer mutation itself, with `fire: true`). If it throws, its writes
      // roll back, but this outer mutation still commits a retry with
      // backoff, so a refund that throws on a timeout is retried, not lost
      // (the lab's #754 caveat). After maxAttempts the timer is stuck.
      async deliverTimer(ctx, args) {
        const db = rawDb(ctx);
        const row = (await db.get(table as never, args.id as never)) as Loose | null;
        const state = row ? stateOf(row) : undefined;
        const timer = state?.timer;
        // It fires only if the row still holds the timer it was scheduled
        // for. Leaving the state dropped it, so a late delivery finds nothing.
        if (!timer || timer.stuck || timer.dueAt !== args.dueAt || timer.attempt !== args.attempt)
          return { status: "stale_timer" };
        const patchTimer = async (next: MachineTimer) =>
          await db.patch(table as never, args.id as never, (field
            ? { [field]: { ...state, timer: withoutUndefined(next) } }
            : { timer: withoutUndefined(next) }) as never);
        if (args.fire) {
          const result = await apply(ctx, args.id, { type: TIMER_EVENT }, { actor: { id: "timer" } }, undefined, true);
          // A timer whose guard blocks can't wait forever, and its state's
          // member must keep its timer, so it's stuck, with the reason.
          if (result.status === "rejected") {
            const { job: _job, ...rest } = timer;
            void _job;
            await patchTimer({ ...rest, stuck: true, lastError: result.reasons.join(" ") });
          }
          return result;
        }
        try {
          return (await ctx.runMutation(timerRef!, { ...args, fire: true })) as TimerResult;
        } catch (error) {
          const message =
            error instanceof ConvexError
              ? String((error.data as { message?: string }).message ?? error.data)
              : error instanceof Error
                ? error.message
                : String(error);
          const attempt = args.attempt + 1;
          if (attempt >= maxAttempts) {
            await patchTimer({ dueAt: timer.dueAt, attempt, lastError: message, stuck: true });
            return { status: "timer_stuck", attempt, error: message };
          }
          const delay = backoffMs * 2 ** (attempt - 1);
          const dueAt = Date.now() + delay;
          const job = await ctx.scheduler.runAfter(delay, timerRef!, {
            machine: rules.id,
            id: args.id,
            dueAt,
            attempt,
          });
          await patchTimer({ job, dueAt, attempt, lastError: message });
          return { status: "timer_retrying", attempt, error: message };
        }
      },
    };
    registry.set(rules.id, runtime);

    const eventValidator = v.union(
      ...Object.entries(rules.events).map(([type, fields]) =>
        v.object({ type: v.literal(type), ...fields }),
      ),
    ) as unknown as Validator<CallerEventOf<C>, "required", string>;

    const machine = {
      implementation,
      id: rules.id,
      table,
      field,
      rev: revField,
      rules,
      states: shape.states,
      manifest,
      version: manifest.version,
      eventValidator,
      stateOf: (row: Loose) => stateOf(row),

      async create(ctx: Ctx, fields: Loose, data: Loose = {}) {
        const db = rawDb(ctx);
        const active = stepsOf(db).at(-1);
        if (active && !active.starts.includes(rules.id))
          fail(
            "UNDECLARED_START",
            `${active.machine}'s ${active.event} step created a ${rules.id}, but its transition doesn't declare \`starts: "${rules.id}"\`.`,
          );
        const initial = rules.initial;
        const timed = shape.members.get(initial)!.timed;
        const after = stateRule(initial).after;
        const dueAt = timed ? Date.now() + after!.ms : undefined;
        const state = withoutUndefined({
          status: initial,
          ...data,
          timer: timed ? { dueAt: dueAt!, attempt: 0 } : undefined,
        });
        const revPart = revField ? { [revField]: 0 } : {};
        // Other machines on the same row start in their initial states. The
        // app can't pass them: that would be setting their state by hand.
        const others: Loose = {};
        if (field)
          for (const other of registry.values()) {
            if (other.table !== table || other.id === rules.id || !other.field) continue;
            if (other.field in fields)
              fail("STATE_WRITE_OUTSIDE_MACHINE", `${table}.${other.field} belongs to ${other.id}, which sets its own initial state.`);
            const start = other.manifest.states.find((item) => item.id === other.manifest.initial)!;
            if (start.data.length || start.timed)
              fail("UNKNOWN_STATE", `${other.id} starts in "${start.id}", which has data, so ${rules.id}.create can't start it.`);
            others[other.field] = { status: start.id };
            if (other.rev) others[other.rev] = 0;
          }
        const id = (await db.insert(
          table as never,
          (field
            ? { ...fields, ...others, [field]: state, ...revPart }
            : { ...fields, ...state, ...revPart }) as never,
        )) as string;
        // The job needs the row's ID, so the timer gets its job just after
        // the insert, in the same mutation.
        if (timed) {
          const job = await ctx.scheduler.runAfter(after!.ms, timerRef!, {
            machine: rules.id,
            id,
            dueAt: dueAt!,
            attempt: 0,
          });
          const timer = { dueAt: dueAt!, attempt: 0, job };
          await db.patch(table as never, id as never, (field
            ? { [field]: { ...state, timer } }
            : { timer }) as never);
        }
        // Once per row, never per step, so the diagram for every version
        // that created a row can still be drawn. Only the first writes.
        if (history && component)
          await ctx.runMutation(component.lib.registerManifest, {
            machine: rules.id,
            version: manifest.version,
            manifest,
          });
        return id;
      },

      async send(ctx: Ctx, id: string, event: Event, sendOptions: SendOptions = {}) {
        // Only callers' events. Received events and the timer's are
        // reserved, so a caller can't claim a build succeeded, or fire a
        // timer early (the lab's v6 friction item 10).
        if (!(event.type in rules.events))
          fail("INVALID_EVENT", `${rules.id} doesn't accept "${event.type}" from callers.`);
        const active = stepsOf(rawDb(ctx)).at(-1);
        if (active)
          fail(
            "UNDECLARED_SEND",
            `${active.machine}'s ${active.event} step sent ${event.type} to ${rules.id} from its effect. Declare it as \`sends\` on the transition.`,
          );
        return await apply(ctx, id, event, sendOptions, undefined, false);
      },

      async inspect(
        ctx: QCtx,
        id: string,
        inspectOptions: { candidates?: Event[]; actor?: Actor } = {},
      ) {
        const db = rawDb(ctx as never);
        const row = (await db.get(table as never, id as never)) as Loose | null;
        if (!row) return null;
        const state = stateOf(row);
        const events: NextStep[] = [];
        for (const type of Object.keys(rules.events)) {
          const candidate = inspectOptions.candidates?.find((item) => item.type === type);
          const hasPayload = Object.keys(rules.events[type]).length > 0;
          const decision = await decide(
            ctx,
            db,
            id,
            row,
            candidate ?? { type },
            inspectOptions.actor,
            undefined,
            !!candidate || !hasPayload,
          );
          const first = stateRule(state.status).final ? undefined : candidates(state.status, type)[0];
          events.push({
            event: type,
            label: first?.label ?? eventLabel(type),
            to: decision.ok === true ? (decision.transition.to ?? null) : (first?.to ?? null),
            allowed: decision.ok,
            ...(decision.ok === false
              ? { code: decision.code, reasons: decision.reasons }
              : { reasons: [] }),
          });
        }
        const after = rules.states[state.status]?.after;
        return {
          status: state.status,
          label: label(state.status),
          ...(revField ? { rev: row[revField] as number } : {}),
          version: manifest.version,
          ...(state.timer && after
            ? {
                timer: withoutUndefined({
                  dueAt: state.timer.dueAt,
                  to: after.to ?? null,
                  label: after.label,
                  attempt: state.timer.attempt,
                  lastError: state.timer.lastError,
                  stuck: state.timer.stuck,
                }),
              }
            : {}),
          events,
        };
      },
      "~types": undefined as never,
    };
    return machine as unknown as Machine<DM, C>;
  }

  return {
    defineMachine,

    /**
     * Wraps `ctx.db` for app mutations: `customCtx((ctx) => ({ db: guard(ctx.db) }))`.
     * The types come from the machines listed; the runtime check covers
     * every machine defined with this `machinesFor`.
     */
    guardWrites<const Ms extends readonly unknown[]>(_machines: Ms) {
      return (db: GenericDatabaseWriter<DM>) =>
        guardDb(db as unknown as AnyDb, ownership) as unknown as GuardedDatabaseWriter<
          DM,
          OwnedBy<DM, Ms>
        >;
    },

    /** The handler for the app's timer mutation: `internalMutation({ args: timerArgs, handler: timer })`. */
    async timer(ctx: StepCtx<DM>, args: TimerArgs): Promise<TimerResult> {
      const machine = registry.get(args.machine);
      if (!machine) fail("UNKNOWN_MACHINE", `No machine "${args.machine}" for this timer.`);
      return await machine.deliverTimer(ctx as unknown as Ctx, args);
    },

    /** Every machine defined so far, for diagrams and checks. */
    manifests: () => [...registry.values()].map((machine) => machine.manifest),
  };
}

// ------------------------------------------------------ Checks and manifest

/** Throws on mistakes the types can't see (or that plain JS callers make). */
function check(rules: Rules, shape: Shape) {
  const problems: string[] = [];
  const known = new Set(shape.states);
  for (const status of shape.states)
    if (!rules.states[status]) problems.push(`State "${status}" (from the schema) has no rules.`);
  for (const status of Object.keys(rules.states))
    if (!known.has(status)) problems.push(`"${status}" isn't a state in the schema's union.`);
  if (!known.has(rules.initial)) problems.push(`initial "${rules.initial}" is not a state.`);
  const effects = rules.effects ?? {};
  const checkTransition = (where: string, from: string[], event: string, item: TransitionRule) => {
    if (item.to !== undefined && !known.has(item.to)) problems.push(`${where} goes to unknown state "${item.to}".`);
    if (!(event in rules.events) && !(event in (rules.receives ?? {})) && event !== TIMER_EVENT)
      problems.push(`${where} is on undeclared event "${event}".`);
    for (const name of asList(item.guard))
      if (!rules.guards?.[name]) problems.push(`${where} uses undeclared guard "${name}".`);
    const target = item.to;
    if (item.effect !== undefined) {
      const effect = effects[item.effect];
      if (!effect) problems.push(`${where} uses undeclared effect "${item.effect}".`);
      else if (target !== undefined ? effect.returns !== target : !from.every((status) => status === effect.returns))
        problems.push(`${where}: effect "${item.effect}" returns ${effect.returns}'s data, not ${target ?? from.join("/")}'s.`);
    } else if (target !== undefined && shape.members.get(target)?.data.length)
      problems.push(`${where} enters "${target}", which has data, so it needs an effect that returns it.`);
  };
  for (const [status, rule] of Object.entries(rules.states)) {
    const timed = shape.members.get(status)?.timed;
    if (rule.final && (rule.on || rule.after)) problems.push(`Final state "${status}" can't have transitions.`);
    if (timed && !rule.after) problems.push(`"${status}" has a timer in the schema, so it needs \`after\`.`);
    if (!timed && rule.after) problems.push(`"${status}" has \`after\`, so its member needs \`timer: machineTimer\`.`);
    if (rule.after && rule.after.to === undefined) problems.push(`"${status}".after needs a \`to\`.`);
    for (const [event, item] of transitionsOf(rule.on)) checkTransition(`"${status}" on ${event}`, [status], event, item);
    if (rule.after) checkTransition(`"${status}" after ${rule.after.ms} ms`, [status], TIMER_EVENT, rule.after);
  }
  for (const [name, group] of Object.entries(rules.groups ?? {})) {
    for (const status of group.states)
      if (!known.has(status)) problems.push(`Group "${name}" has unknown state "${status}".`);
    for (const [event, item] of transitionsOf(group.on)) {
      if (item.to === undefined) problems.push(`Group "${name}" on ${event} needs a \`to\`.`);
      checkTransition(`group "${name}" on ${event}`, [...group.states], event, item);
    }
  }
  for (const type of Object.keys(rules.events))
    if (type.startsWith("$")) problems.push(`Event "${type}": names starting with "$" are reserved.`);
  for (const type of Object.keys(rules.receives ?? {}))
    if (type in rules.events) problems.push(`"${type}" is both a caller event and a received one.`);
  if (problems.length) throw new Error(`defineMachine("${rules.id}"):\n- ${problems.join("\n- ")}`);
}

function buildManifest(rules: Rules, shape: Shape): Manifest {
  const transition = (
    source: string,
    sourceKind: "state" | "group",
    event: string,
    item: TransitionRule,
    delayMs?: number,
  ): Manifest["transitions"][number] =>
    withoutUndefined({
      source,
      sourceKind,
      event,
      kind: delayMs !== undefined ? "delayed" : event in (rules.receives ?? {}) ? "received" : "event",
      to: item.to ?? null,
      guards: asList(item.guard).map((name) =>
        withoutUndefined({ name, description: rules.guards?.[name]?.description }),
      ),
      effect: item.effect
        ? withoutUndefined({ name: item.effect, description: rules.effects?.[item.effect]?.description })
        : undefined,
      sends: asList(item.sends).map((rule) => ({ ...rule })),
      starts: asList(item.starts),
      label: item.label,
      note: item.note,
      description: item.description,
      delayMs,
    }) as Manifest["transitions"][number];

  const unversioned: Omit<Manifest, "version"> = {
    id: rules.id,
    name: rules.name ?? rules.id,
    ...(rules.description ? { description: rules.description } : {}),
    table: rules.table,
    field: rules.field ?? null,
    initial: rules.initial,
    states: shape.states.map((status) =>
      withoutUndefined({
        id: status,
        label: rules.states[status]?.label ?? status,
        description: rules.states[status]?.description,
        final: !!rules.states[status]?.final,
        timed: shape.members.get(status)!.timed,
        data: shape.members.get(status)!.data,
      }),
    ),
    groups: Object.entries(rules.groups ?? {}).map(([id, group]) =>
      withoutUndefined({ id, label: group.label ?? id, description: group.description, states: [...group.states] }),
    ),
    receives: Object.entries(rules.receives ?? {}).map(([event, { from }]) => ({ event, from })),
    transitions: [
      ...Object.entries(rules.groups ?? {}).flatMap(([id, group]) =>
        transitionsOf(group.on).map(([event, item]) => transition(id, "group", event, item)),
      ),
      ...shape.states.flatMap((status) => {
        const rule = rules.states[status];
        const list = transitionsOf(rule?.on).map(([event, item]) => transition(status, "state", event, item));
        if (rule?.after) list.push(transition(status, "state", TIMER_EVENT, rule.after, rule.after.ms));
        return list;
      }),
    ],
  };
  // The version is whatever the rules and the states' validators say,
  // hashed: change a target, a guard, a label, an event's payload or a
  // state's data and it changes. Nobody has to remember to bump it.
  const version = hash(
    canonical({
      manifest: unversioned,
      members: Object.fromEntries([...shape.members].map(([status, member]) => [status, member.json])),
      events: Object.fromEntries(
        Object.entries(rules.events).map(([type, fields]) => [
          type,
          Object.fromEntries(
            Object.entries(fields).map(([name, validator]) => [
              name,
              // Convex validators carry their JSON form; not in the public types.
              (validator as unknown as { json: unknown }).json,
            ]),
          ),
        ]),
      ),
    }),
  );
  return { ...unversioned, version };
}

export type { FunctionReference };

/**
 * The declared links, checked across machines: each `sends` names a machine
 * that's defined and an event it `receives` from the sender, and each
 * `starts` names a defined machine. The types can't see across machines
 * (each module would import the other's type), so the diagram script and a
 * test run this instead.
 */
export function checkLinks(machines: Manifest[]): string[] {
  const problems: string[] = [];
  const byId = new Map(machines.map((machine) => [machine.id, machine]));
  for (const machine of machines)
    for (const item of machine.transitions) {
      const where = `${machine.id} ${item.source} on ${item.event}`;
      for (const started of item.starts)
        if (!byId.has(started)) problems.push(`${where} starts "${started}", which isn't defined.`);
      for (const send of item.sends) {
        const target = byId.get(send.machine);
        if (!target) problems.push(`${where} sends to "${send.machine}", which isn't defined.`);
        else if (!target.receives.some((received) => received.event === send.event && received.from === machine.id))
          problems.push(`${where} sends ${send.event} to ${send.machine}, which doesn't receive it from ${machine.id}.`);
      }
    }
  for (const machine of machines)
    for (const received of machine.receives)
      if (!machines.some((other) => other.id === received.from && other.transitions.some((item) => item.sends.some((send) => send.machine === machine.id && send.event === received.event))))
        problems.push(`${machine.id} receives ${received.event} from ${received.from}, which never sends it.`);
  return problems;
}
