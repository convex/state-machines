# State machines for Convex

[Docs](https://grandiose-aardvark-778.convex.site) · [Playground](https://grandiose-aardvark-778.convex.site/playground) · [Examples](https://grandiose-aardvark-778.convex.site/examples)

[![Made-up tea orders moving between their states, with each move lighting up its arrow on the diagram](https://raw.githubusercontent.com/convex/state-machines/main/docs/orders.gif)](https://grandiose-aardvark-778.convex.site)

Write your app's lifecycles (an order, a build, a booking) as state machines that run inside your own Convex mutations. The rules are plain data, so the diagram is drawn from the same rules the code runs and can't drift from it. The state is a typed field on your own row, so you query it like any other field.

It's a Convex component, `@convex-dev/state-machines`: a library your mutations call, and a small component that keeps each machine's history. It's experimental.

## Why

We've been climbing the abstraction ladder for a long time now. We used to understand machine code, then assembly, then C, then higher-level languages like Java and JavaScript, and at each step most of us stopped reading the level below.

To be totally honest, most of us don't really read the code anymore either, the agents write it. So if we still want to understand our apps at all, I think our understanding has to move up a level too. What I'm proposing is that the next level is the state machine: the states your app can be in, and the ways it can get from one to another.

Now this won't give you the whole picture. Plenty of an app isn't a state machine, so there's other work you'll still need to do to understand the rest of it. But it does bite off a good chunk: the lifecycles, the things in your app that move through stages over time, which in my experience is where a lot of the nasty bugs live.

The important bit is that the diagram isn't something someone drew after the fact. It's generated from the same rules the code runs, so you can look at it and see what your agent actually built, without reading the code.

The great thing about doing this on Convex is that the states live right in your schema, so you can see exactly which states a row can be in, and the database holds you to them. A row's state has to be one of those states, with exactly that state's data, or Convex won't store it. So a project can't be `building` without the version it's building, for example.

## How it works on Convex

- **The state lives on your row.** It's a union in your schema, one member per state, tagged with `kind`. Each state carries only its own data, so a combination that makes no sense can't be stored, and `state.kind` takes an ordinary index.
- **A step is one mutation.** Guards can read the database, effects write your tables, and the new state commits with them, or nothing does.
- **Asking is free.** `inspect` runs the same decision as `send` without writing, in a query, so a page can show what you can do next, and why not, reactively.
- **A timer is a deadline in its state.** One loop, on the [Batch Worker](https://github.com/convex/batch-worker#readme) the library's component brings with it, finds the rows whose deadline has passed, through an index, and sends each its event. With no deadline pending, nothing runs at all.

[What if a person edits a form while an agent is thinking?](#when-a-person-and-an-agent-edit-the-same-form) See also [Patterns](#patterns) and the [FAQ](#faq).

## Install

Install it from npm:

```bash
npm install @convex-dev/state-machines
```

Then install its component in `convex/convex.config.ts`. It keeps history and runs the timers' loop, on a Batch Worker of its own:

```ts
import { defineApp } from "convex/server";
import stateMachines from "@convex-dev/state-machines/convex.config.js";

const app = defineApp();
app.use(stateMachines);
export default app;
```

## How to use it

The walkthrough is [examples/tea](examples/tea/README.md): a little tea shop with one table of orders. An **order** is paid for and waits to be made, steeps, goes on the counter, and is collected. Nobody starts it within 2 minutes and it's refunded, it steeps for 3 minutes, and if nobody collects it within 15 minutes it has gone cold and is poured away.

### 1. The states, in your schema

Each state holds only its own data. A timer's deadline is a field in its state, a time in ms, and each timer gets an index on `["state.kind", "state.<field>"]` so the timers' loop finds the rows due without a scan. The catalog refuses to load without it, and says which line to add.

```ts
// convex/states.ts
export const orderState = v.union(
  v.object({ kind: v.literal("waiting"), sugars: v.number(), startBy: v.number() }),
  v.object({ kind: v.literal("steeping"), sugars: v.number(), madeBy: v.string(), steepUntil: v.number() }),
  v.object({ kind: v.literal("ready"), readyAt: v.number(), collectBy: v.number() }),
  v.object({ kind: v.literal("collected"), collectedAt: v.number() }),
  v.object({ kind: v.literal("refunded"), reason: v.string() }),
  v.object({ kind: v.literal("cold") }),
);

// convex/schema.ts
export default defineSchema({
  orders: defineTable({ customer: v.string(), state: orderState })
    // One index per timer, so the timers' loop finds the orders due without a scan.
    .index("by_state_startBy", ["state.kind", "state.startBy"])
    .index("by_state_steepUntil", ["state.kind", "state.steepUntil"])
    .index("by_state_collectBy", ["state.kind", "state.collectBy"]),
});
```

### 2. The rules, then the code behind them

The first argument is the rules, as data. The second is the code that the names in the rules point at.

```ts
// convex/order.ts
import { defineMachine } from "@convex-dev/state-machines";

export const order = defineMachine(schema, {
  name: "order",
  table: "orders",
  callers: { customer: "Only the customer can do that.", staff: "Only the staff can do that." },
  events: {
    customer: { PLACE: {}, ADD_SUGAR: {}, CANCEL: {}, COLLECT: {} },
    staff: { START: { madeBy: v.string() } },
  },
  guards: { underFourSugars: "That's already four sugars." },
  states: {
    start: { on: { PLACE: { to: "waiting", effect: "place" } } }, // how a row is born
    waiting: {
      timers: { NOBODY_STARTED: { at: "startBy", after: START_WITHIN_MS } }, // 2 minutes
      on: {
        NOBODY_STARTED: { to: "refunded", effect: "refundUnstarted" },
        ADD_SUGAR: { guard: "underFourSugars", effect: "addSugar" }, // no `to`: stays waiting
        START: { to: "steeping", effect: "startSteeping" },
        CANCEL: { to: "refunded", effect: "cancel" },
      },
    },
    steeping: {
      timers: { STEEPED: { at: "steepUntil", after: STEEP_MS } },
      on: { STEEPED: { to: "ready", effect: "serve" } },
    },
    ready: {
      timers: { WENT_COLD: { at: "collectBy", after: COLLECT_WITHIN_MS } },
      on: { WENT_COLD: { to: "cold" }, COLLECT: { to: "collected", effect: "collect" } },
    },
    collected: {}, refunded: {}, cold: {}, // final: nothing more happens
  },
}, {
  callers: { customer: () => true, staff: () => true }, // a real app checks ctx.auth here
  guards: { underFourSugars: (_ctx, { state }) => state.sugars < MAX_SUGARS },
  effects: {
    place: async () => ({ kind: "waiting", sugars: 0 }), // the library fills in startBy
    addSugar: async (_ctx, { state }) => ({ ...state, sugars: state.sugars + 1 }),
    startSteeping: async (_ctx, { state, event }) => ({ kind: "steeping", sugars: state.sugars, madeBy: event.madeBy }),
    serve: async () => ({ kind: "ready", readyAt: Date.now() }),
    // collect, refundUnstarted, cancel: return the state they enter
  },
});
```

A timer comes in two forms, and they differ in who sets the field:

- `{ at: "startBy", after: ms }`: the library sets `startBy` to now + `after` on entering the state, so the effect leaves it out. A transition with no `to` keeps it, so adding a sugar doesn't move the order's place in the queue. A timer's own transition that stays sets it afresh, which makes a repeating timer.
- `{ at: "countBy" }`: the effect writes the field, and the timer moves when the field does. A timer's own transition that stays must leave a later deadline.

### 3. Wiring it up

Every machine goes in one catalog, which checks them together when the app loads and makes the app's builders. With timers or `ignore` links it takes `functions`: the app's three functions the library calls back, as only the app's own functions can read its tables. `machines.defineFunctions()` registers them, and an operator's four, for the file to export in one line.

```ts
// convex/machines.ts
import { defineMachines, type Machines } from "@convex-dev/state-machines";

export const machines: Machines<typeof schema> = defineMachines(schema, [order], {
  component: components.stateMachines,
  functions: internal.machines, // deliverEvent, findDueTimers and deliverDueTimers, exported below
});
// deliverEvent (timers and `ignore` links), the timers' loop, and for an operator:
// the timers whose step is failing, trying them again, waking the loop, and pruning history.
export const { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop, pruneHistory } = machines.defineFunctions();

// convex/functions.ts: what app code imports instead of ./_generated/server
export const { mutation, internalMutation, internalQuery } = machines;
```

### 4. Calling it

```ts
// convex/orders.ts
export const addSugar = mutation({
  args: { orderId: v.id("orders") },
  returns: order.results.send,
  handler: async (ctx, { orderId }) => await order.send(ctx, orderId, { type: "ADD_SUGAR" }),
});

// What the order can do next, and why not, with its pending timer. Reactive, like any query.
export const nextSteps = query({
  args: { orderId: v.id("orders") },
  returns: order.results.inspect,
  handler: async (ctx, { orderId }) => await order.inspect(ctx, orderId),
});
```

A fifth sugar throws a `ConvexError` with why, rolling the whole mutation back so nothing half-saves:

```ts
{ code: "GUARD_BLOCKED", message: "That's already four sugars.", reasons: ["That's already four sugars."] }
```

If you'd rather handle a refusal as a value (a worker loop, a webhook, a UI button), call `order.trySend` or `order.tryCreate`: they return `{ status: "done", ... }` or `{ status: "rejected", code, reasons }`.

### 5. The diagram

`drawStateDiagram(manifest)` draws one machine as Mermaid, and `drawLinkedDiagram(manifests)` draws every machine and the links between them, from `machines.manifests`. The example's `npm run diagrams` writes them to [docs/diagrams.md](examples/tea/docs/diagrams.md), and its check fails if they're out of date. Here's the order:

```mermaid
stateDiagram-v2
  direction LR
  state "waiting" as waiting
  waiting : sugars, startBy
  note right of waiting
Paid for, and in the queue to be made.
  end note
  state "steeping" as steeping
  steeping : sugars, madeBy, steepUntil
  note right of steeping
The tea is steeping in the pot.
  end note
  state "ready" as ready
  ready : readyAt, collectBy
  note right of ready
It sits on the counter, waiting for the
customer.
  end note
  state "collected" as collected
  collected : collectedAt
  note right of collected
The customer has it.
  end note
  state "refunded" as refunded
  refunded : reason
  note right of refunded
The customer got their money back.
  end note
  state "cold" as cold
  note right of cold
Made, never collected, and poured away.
  end note
  [*] --> waiting : PLACE (customer) / place
  waiting --> refunded : NOBODY_STARTED after 2 minutes / refundUnstarted
  waiting --> waiting : ADD_SUGAR (customer) [underFourSugars] / addSugar
  waiting --> steeping : START(madeBy) (staff) / startSteeping
  waiting --> refunded : CANCEL (customer) / cancel
  steeping --> ready : STEEPED after 3 minutes / serve
  ready --> cold : WENT_COLD after 15 minutes
  ready --> collected : COLLECT (customer) / collect
  collected --> [*]
  refunded --> [*]
  cold --> [*]
```

### 6. What it all means

The diagram shows what can happen. Descriptions say what it means: a plain sentence on the machine, each state, each transition and each timer, written for someone learning the system rather than reading its code. Without them the meaning lives in code comments, which never reach the diagram. With them, the diagram explains the app's architecture, not just where each row is right now. An agent writes them as it writes the rules, while it knows why each one is there.

```ts
export const order = defineMachine(schema, {
  name: "order",
  table: "orders",
  description: "A cup of tea, from the customer paying to them walking off with it, or getting their money back.",
  // ...
  states: {
    start: { on: { PLACE: { to: "waiting", effect: "place", description: "The customer pays for a cup of tea, with no sugar yet." } } },
    waiting: {
      description: "Paid for, and in the queue to be made.",
      timers: { NOBODY_STARTED: { at: "startBy", after: START_WITHIN_MS, description: "Nobody started it within two minutes of paying." } },
      on: {
        NOBODY_STARTED: { to: "refunded", effect: "refundUnstarted", description: "The shop refunds an order nobody got to." },
        // ...
      },
    },
    refunded: { description: "The customer got their money back." },
    // ...
  },
}, { /* ... */ });
```

They're optional, and the manifest carries them, so a page that draws the machines can show them. `drawStateDiagram` puts each state's beside it as a note, and `explainTransitions(manifest)` writes the transitions out in words, as Markdown for under the diagram. `listMissingDescriptions(machines.manifests)` lists whatever has none, and each example's `diagrams:check` fails on it, so a new rule arrives with its meaning. Events have none: their objects are payloads, where `description` would be a field. A guard's "why not" and a role's refusal stay as they are, as they answer a caller, not a reader.

### 7. The viewer, in your own admin page

The viewer draws every machine from its rules, with live counts on each state, the rows in a state, and one row's state, history, parent and children. It ships in the package as a React component. Export the catalog's `machines.defineViewer(...)` functions, with your app's own admin check as `read` (every query answers null when it says no), and leave out `send` for a read-only page:

```ts
// convex/viewer.ts
const viewer = machines.defineViewer({ read: async (ctx) => await isAdmin(ctx) });
export const { getOverview, countRowsByState, listRows, findRow } = viewer.defineFunctions();
```

`viewer.defineFunctions()` registers the reads as public queries, and `sendEvent` and `createRow` (an operator's, behind a `send` check) with the catalog's `mutation`. An app with its own wrapped `query` or `mutation` passes them, `viewer.defineFunctions({ query })`. The handlers are on `viewer` too, with their args in `viewerArgs`, for an app that wraps one.

```tsx
// The admin page. React is a peer dependency, like convex.
import { MachinesViewer } from "@convex-dev/state-machines/viewer";
import "@convex-dev/state-machines/viewer.css";

<MachinesViewer functions={api.viewer} config={{ settings: { theme: "dark" } }} />
```

- It uses the app's own `ConvexProvider` (or a `client` you pass), so the queries run as whoever's signed in.
- It routes by the URL's hash (`#/`, `#/t/<table>`, `#/r/<table>/<id>`), and only the hash: the page that hosts it keeps its path and query, and the app's router never sees the viewer's moves.
- It sizes to its container, and its styles are all under `.mv`. Set `--mv-top` on it or a parent to the height of the app's own sticky header, so its bar and side panel stop below it.
- `config.settings.theme` starts it in the app's theme (`"system"`, `"dark"` or `"light"`). The person can still change it in its settings, which are kept in localStorage.

`viewer/` in this repo is its dev app, and `npm run build:viewer` builds it into `dist/viewer`.

## Using it in an existing app

You can move one lifecycle at a time: an order, a build, a booking. Each one does mean reshaping the table it lives on, and changing the code that writes to it. Your other tables stay as they are, even one that already has a `state` union you'll move over later (see "State fields that aren't machines yet" below).

**What changes**

- **The table.** A status field, and the optional fields only some statuses use (`status: "failed"` with `error?` and `refundedAt?`), become one `state` field: a union with a member per state, each holding only its own data. A state with a timer holds its deadline as one of its fields, with an index on it. The table's other fields stay.
- **Reads.** `row.status` becomes `row.state.kind`, and an index on `status` becomes one on `state.kind`.
- **Writes.** A patch that sets the status becomes an event, `machine.send(ctx, id, event)`. An insert becomes `machine.create(ctx, fields, event)`, and a delete becomes a transition into a final state, or `purge`. Webhooks and actions report back through an internal mutation, as `server` events.

**How to move one over**

1. **Write the machine** from what your code does today: its states, events, guards and effects. Draw it with `drawStateDiagram` and check the picture matches the lifecycle you think you have. It often doesn't, and that's the point.
2. **Migrate the rows** the usual Convex way. Add `state` as an optional field, have the code that writes the status set `state` too, and backfill every row from its old fields with a migration ([the migrations component](https://www.convex.dev/components/migrations) helps). Then, in one deploy, make the field required and add the machine: `defineMachine` needs the field required. A migration writes `state` directly, which the lint rule flags, so give its `eslint-disable` a reason.
3. **Switch the code** that touches the table onto the catalog's builders (`convex/functions.ts`), one function at a time, turning each status write into an event. Code still on Convex's own builders isn't guarded, which is what lets you switch gradually. Once nothing uses the old fields, drop them, and refuse the raw builders with a lint rule (the example apps' `no-restricted-imports`), so nothing slips back.
4. **Wake the timers.** The backfill writes each timed state's deadline itself, when the row should have been due (an order placed at 10:00 that nobody started has `startBy` at 10:02). The timers' loop only hears of a deadline from the library's own steps, so once the machine is live, call `wakeTimerLoop` once: the loop wakes, delivers what's overdue, and sleeps until the next one.

```bash
npx convex run machines:wakeTimerLoop
```

History starts from the first step each row takes through the machine.

**State fields that aren't machines yet**

The catalog takes any field named `state` or `<name>State` that holds a union tagged with `kind` to be a machine's, so it fails to load if no machine is on one, and it guards each one. If a table already has one that you'll move over later, list it in `notMachines` until then, as `"table.field"`:

```ts
export const machines: Machines<typeof schema, "renewals.state"> = defineMachines(schema, [approval], {
  component: components.stateMachines,
  notMachines: ["renewals.state"], // a state union with no machine yet
});
```

Those fields are then the app's, as before: the catalog's builders insert, patch and delete their rows with no check, and their types allow it, as `Machines` takes the same list. Give the lint rules the list too, with `machines.recommended({ notMachines })` (see [Lint rules](#lint-rules)). A machine's effects are typed before the catalog is, so their `ctx.db` still refuses those writes at compile time, though not at runtime: write them from the handler. For the same reason, if the field is on a machine's own table, that machine's `create` types leave it out, as they can't tell it from another machine's state: pass it with a cast. At runtime `create` takes it, and refuses a machine's state or timers passed that way. When a machine takes the field, take it off the list. The catalog refuses an entry that a machine is on, or that isn't a state field in the schema.

## The pieces

- **Events, by who sends them.** A role (`customer`), `server` (internal code), another machine, or a timer. A role comes with the sentence a refused caller gets, and its check runs before any guard.
- **Guards** are named in the rules with their "why not", and get a database reader and who's asking. A list of transitions for one event is tried in order: `[1. retriesLeft]`, then `[else]`.
- **Effects** return the whole next state, typed as the state the transition enters. They can write your tables (the refund), never a machine's state, and have no `runMutation` or `runQuery` so a nested call can't step the row out from under them. A transition into a state with no data of its own can leave `effect` out.
- **Jobs** let a transition, including a `start`, queue background work with `job: "charge"` or `job: ["charge", "notify"]`. After the step and its links succeed, the outermost call runs each declared handler in order, in the same mutation. A refused step or a discarded `ignore` branch contributes no jobs. With the catalog's builders, if a handler throws, the mutation rolls back even if the caller catches the error.
  - The handler gets the guarded `ctx.db` and can call components with `runMutation` and `runQuery`. Await the enqueue. A nested mutation gets its own context, so keep further machine moves in links or send an event later from the worker's completion callback.
  - `state` and `next` describe that transition. On `start`, `state` is undefined. The handler reads `row` afresh, so a link may already have moved it on. Check that the work still applies before queuing it. If you use row-level security, the outer mutation needs read access to those rows.
- **A row is born by an event.** `create(ctx, fields, event)` runs the `start` transition. A transition can also `creates` rows of another machine, as a project's BUILD creates a version. If several machines share that table, name any one of them: one `create` starts them all.
- **Links** tell another machine about a step, once it's saved. `rollback` means both steps happen or neither does. `ignore` means a refusal over there doesn't undo this step, and history records why. A bug over there fails this step either way, so it gets retried once it's fixed.
- **Timers** are events the clock sends, at a deadline that's a field of the state: `{ at: "startBy", after: ms }` has the library set it on entering the state, and `{ at: "countBy" }` has the effect write it. Each needs an index on `["state.kind", "state.<at>"]`. Leaving the state removes the deadline, so there's no scheduled job per row to cancel. A transition with no `to` keeps the deadline. One loop delivers them, on the component's own Batch Worker, by calling the app's `findDueTimers` and `deliverDueTimers` (from the catalog's `functions`). A timer fires at or after its deadline, never before, and once. The loop delivers up to 25 rows a run, the most overdue first, so in a burst of thousands due together the last ones can be seconds late. With nothing due it sleeps until the next deadline or retry (at most 7 days at a time). With neither, it sleeps until woken.
- **A timer whose step throws** is recorded in the component with one line of its error, and the row stays in its state, overdue. The loop tries it again after 1 minute, then 5, 25 and 125, then every 6 hours, and the other rows go on meanwhile. If the deadline changes and delivery fails again, the new deadline gets its own first retry after a minute. `listFailingTimers` lists them. Once 50 rows are failing on one timer in one state, the loop stops scanning that timer until `retryFailingTimers`, which, once the bug is fixed, tries them straight away.
- **The component**, `stateMachines`, keeps history and the failing timers, and runs the timers' loop on its own Batch Worker, at `stateMachines/batchWorker` in the dashboard. In an app with no timers that Batch Worker stays empty: no rows, nothing scheduled. The loop logs at Batch Worker's default level; `app.use(stateMachines, { env: { TIMERS_LOG_LEVEL: "DEBUG" } })` shows its pings and sleeps.
- **History** is a fact per step, kept by the component and read with `machine.listHistory(ctx, id, { paginationOpts })`. Each recorded fact takes one call to the component. To page it live in React, use `usePaginatedQuery` from `convex-helpers/react`: the one in `convex/react` can drop rows between pages when new facts arrive. With `history: false`, the machine skips history writes and logs refusals. Timers still use the component.
- **Deleting** a row is a transition into a final state. `purge` is for operators, and `ctx.db.delete` on a machine's table is refused.
- **Refusals.** `send` and `create` throw `ConvexError({ code, message, reasons })` before anything is written, rolling back the mutation unless caught. `trySend` and `tryCreate` return `{ status: "done", ... }` or `{ status: "rejected", code, reasons }` instead, leaving the row as it was. `NOT_ALLOWED`: the caller's role check said no. `NOT_ACCEPTED`: the row's state doesn't take that event (COLLECT while the order is still waiting). `GUARD_BLOCKED`: the state takes it, and a guard said no; `reasons` has the guard's sentence.
- **`deliverEvent`** is the internal mutation that delivers each due timer and runs `ignore` links, so a refusal over there can roll back on its own without undoing this step. The catalog won't load without its `functions` once a machine has a timer or an `ignore` link. `findDueTimers` and `deliverDueTimers` are what the timers' loop calls in the app: the query that finds the rows due, and the mutation that delivers each in a sub-transaction of its own. They live in the app because a component can't read the app's tables.
- **Field names.** The catalog takes any field named `state` or `<name>State`, holding a union tagged with `kind`, as a machine's. One lifecycle on a table uses `state`; two use names like `paymentState` and `fulfillmentState`, each with its own machine.
- **The write guard.** The app's mutation builders give a `ctx.db` that can't write a machine's state: a type error, an error at runtime, and a lint rule for casts. `server` events and `purge` need the `internalMutation` builder's ctx. The `internalQuery` builder carries the same brand, for what an operator's page reads live.
- **Your own `ctx.db` wrappers** (convex-helpers' triggers or row-level security) go on the builders you pass to `defineMachines`, as in `mutation: customMutation(mutation, customCtx(triggers.wrapDB))`, and the same for `internalMutation`. The machines' reads and writes then go through the wrapper too, so row-level rules have to allow them, including in timer deliveries, which have no signed-in user. The wrapper and its trigger functions sit under the write guard, so they can write state fields. Layered over the catalog's builders instead (`customMutation(machines.mutation, …)`), `create`, `tryCreate`, `send`, `trySend`, `purge` and `deliverEvent` throw `WRAPPED_DB` before writing.

## API

```ts
// rules:      { name, table, field?, description?, history?: false, callers?: { [role]: whyNot }, guards?: { [name]: whyNot },
//               events: { [role | "server" | machine]: { [EVENT]: payload } }, states: { start: { on }, [kind]: { description?, timers?, on? } } }
// a timer:    { [EVENT]: { at: "requiredNumberField", after?: ms, description? } }, with `after` the library sets the field on entering the state
// on:         { [EVENT]: transition | transition[] }, a list tried in order, never empty
// transition: { to?, guard?, effect?, job?: name | name[], sends?: [{ machine, event, onRefused: "rollback" | "ignore" }], creates?: { machine, event }, description? }
// code:       callers: { [role]: (ctx, { id, row }) => boolean },  guards: { [name]: (ctx, { id, row, state, event, from }) => boolean },
//             effects: { [name]: async (ctx, { id, row, state, event, from, to, create }) => nextState },
//             jobs: { [name]: async (ctx, { id, row, state, next, event, from }) => void },
//             links: { "machine.EVENT": ({ db, id, row, state, next, event }) => id | id[] }

await order.create(ctx, fields, event)       // { id, from: "start", to }, or throws ConvexError({ code, message, reasons })
await order.send(ctx, id, event)             // { from, to, created }, or throws ConvexError({ code, message, reasons })
await order.tryCreate(ctx, fields, event)    // done { status: "done", id, from: "start", to } or rejected { status: "rejected", code, reasons }
await order.trySend(ctx, id, event)          // done { status: "done", from, to, created } or rejected { status: "rejected", code, reasons }
await order.inspect(ctx, id, eventsToTry?)   // { kind, events this caller may send, timers: [{ event, dueAt }] }, or null
await order.purge(ctx, id, { force? })       // internal ctx only: deletes a row in a final state, its deadlines with it
await order.listHistory(ctx, id, { paginationOpts, order? }) // its history, oldest first, from the component
order.events.customer, order.startEvents.customer // validators for an endpoint's args
order.results.send                           // validators for its `returns`: create, send, tryCreate, trySend and inspect
defineMachines(schema, machines, { component?, functions?: { deliverEvent, findDueTimers, deliverDueTimers }, notMachines?: ["table.field"], mutation?, internalMutation?, internalQuery? })
machines.defineFunctions()                   // { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop, pruneHistory }, registered
machines.defineViewer({ read, send? }).defineFunctions({ query?, mutation? }) // { getOverview, countRowsByState, listRows, findRow, sendEvent, createRow }, registered
machines.listFailingTimers(ctx)              // internal ctx only, a query's too: timers whose step threw, with the error and the next try
machines.retryFailingTimers(ctx, { machine?, state?, event? }) // internal ctx only: forgets those failures, so the loop tries them straight away
machines.wakeTimerLoop(ctx)                  // internal ctx only: after code writes deadlines itself, so the loop sees them
machines.pruneHistory(ctx, { before })       // internal ctx only
timerLimits                                  // { batch: 25, failingCap: 50, maxSleepMs: 7 days }
listMissingDescriptions(machines.manifests)  // ["order: state waiting", ...]: what has no description yet
drawStateDiagram(manifest, all?), drawLinkedDiagram(manifests), explainTransitions(manifest) // Mermaid, and the transitions in words
// Refusals: NOT_ALLOWED, NOT_ACCEPTED, GUARD_BLOCKED (thrown by send/create as ConvexError({ code, message, reasons }), returned by trySend/tryCreate). Other errors: ConvexError({ code, message }). A wiring mistake throws when the app loads.
```

## Patterns

- **A field every state shares, that only the machine may change** (a subscription's `plan`). Put it in every member of the union with a shared spread, `{ kind: v.literal("active"), ...billing }`. It's then state: the write guard protects it, and only an event changes it.
- **Children at birth.** A start can't create, as its row doesn't exist yet. Create the parent, then send it an init event whose transition `creates` the children, in the same mutation.
- **One event from several senders.** For people, a role whose check ORs (`staff: isOwner || isAdmin`). For machines, two event names sharing one transition constant: `on: { DISCARD: discard, POST_ARCHIVED: discard }`.
- **A wide fan-out.** One step sends 100 links at most. To tell more rows than that, have the effect schedule an internal mutation that sends a server event to one page of rows and schedules the next.
- **Webhook dedupe.** Keep the provider's event ID once the step is done, as Let's Build It's `projects.report` does, so a retry is dropped and a refused report can run again.
- **Suspend and restore.** Keep the state to go back to in the suspended state's data, and give the restoring event a guarded list, one guard per state it can return to.
- **Calling an outside service.** For a payment, enter `charging` with a unique `opId`. Have the transition's job await `pool.enqueueAction(ctx, internal.payments.charge, { opId }, { retry: true, context: { id, opId }, onComplete: internal.payments.finish })`. [Workpool](https://www.convex.dev/components/workpool) can retry the action, so use the same `opId` as the provider's idempotency key on every attempt.
  - Define `finish` with `machines.internalMutation` and `args: vOnCompleteArgs(v.object({ id: v.id("payments"), opId: v.string() }))` so it can send a `server` event. Ignore a late result unless the row is still `charging` with that `opId`. Map the action's return value to `PAID` or `DECLINED` and handle failed and canceled work too.
  - The charge can go through even if the completion callback fails. Give `charging` a deadline that checks the payment with the provider before deciding what to do next.
- **Two independent things on one row.** Give each its own machine on its own field (`paymentState`, `fulfillmentState`), both born by the same event. Each draws its own diagram.

### When a person and an agent edit the same form

An agent reads a draft. While it's deciding whether to submit it, you change the title. It's still a draft, so `SUBMIT` can succeed with a title the agent never saw.

The [publishing example](examples/coordination/convex/publishing/functions.ts) keeps the title and body beside `state`. Comparing the whole state, as the [booking example](examples/coordination/convex/booking/functions.ts) does, would miss a change to either field.

If the agent has to review the exact text it submits, add a `contentVersion: v.optional(v.number())` field to the [revisions table](examples/coordination/convex/schema.ts). Set it to zero when you [create a revision](examples/coordination/convex/publishing/post.ts). Treat a missing version on older revisions as zero when reading, editing or submitting. If you want to make the field required later, backfill it first.

In every mutation that edits the text, read the draft and bump the version in the same write, even if the edit puts the old title back.

```ts
// In writeDraft, after checking access and that the row is still a draft
await ctx.db.patch("revisions", revisionId, {
  title, body, contentVersion: (row.contentVersion ?? 0) + 1,
});
```

In the example, `readDraft` returns the text and its version together. The tool passes that version back to `submitReviewed` as a required argument (`expectedVersion: v.number()`). The example lets anyone review. In your app, check the caller's access on both calls. Compare the version and send the event in the same mutation.

```ts
const draft = await ctx.db.get("revisions", revisionId);
if (!draft) throw new Error("Draft not found");
if ((draft.contentVersion ?? 0) !== expectedVersion) {
  return { status: "stale" as const };
}
return await revision.trySend(ctx, revisionId, { type: "SUBMIT" });
```

On `stale`, read the draft again and decide whether to submit the new text. Retrying with the latest number alone would submit the unseen title. Give the agent only the checked endpoint. If two people can overwrite each other's text, use the same check on save.

The [publishing tests](examples/coordination/convex/publishing/publishing.test.ts) cover an edit, an edit that gets undone and an attempt to submit through the general event endpoint.

This counter belongs to your app. It covers the text. If the decision also depends on another row, such as stock at a warehouse, check that condition in a guard when the event runs.

## FAQ

**What happens to rows when I change a machine?**
The rules are code, so a change applies to every row from its next event. Rows don't pin a version. What a row stores is its state, so that's the part to be careful with:
- Adding a state, an event, a guard or a transition needs nothing else.
- Removing or renaming a state means moving the rows in it first. Convex checks every row against the schema when you deploy, so it refuses a deploy that would leave a row in a state the union no longer has. Keep the old member, migrate those rows out, then remove it.
- Changing a state's data is an ordinary schema change: widen, migrate, narrow.
- Renaming an event breaks callers still sending the old name (`INVALID_EVENT`). Renaming a machine starts its history again, as history is kept by the machine's name.

**What shouldn't be a state machine?**
A machine is for something that moves through stages over time, where what's allowed depends on the stage, and people, servers, timers or other rows can move it. Most of an app isn't like that, so leave the rest as plain code:
- Fields you just edit, like a name, a profile, settings or a prompt, stay plain fields on the row. The exception is a field that only the machine may change: see "A field every state shares" under Patterns.
- Numbers that go up and down, like credits, stock or a position, aren't states. Guards and effects read and write them. Something that changes every few seconds belongs in a table of its own.
- What a page shows, search and aggregates are queries.
- A straight pipeline with retries draws a single line. [The workflow component](https://www.convex.dev/components/workflow) may fit it better.
- Rules across many rows, and the logic inside an effect, stay in code. The diagram shows a guard's or an effect's name, not what it does.

So the diagrams show your app's lifecycles, not the whole app.

**And when I change a timer?**
A deadline is data, so rows already waiting keep the one they have. Change an `after` and they keep the deadline they have until they next enter the state, unless a migration rewrites it (then call `wakeTimerLoop`). Remove a timer and the loop stops looking for it: drop its field from the state, and its index, as an ordinary schema change.

**And when I add a timer to a state that already has rows?**
Its field is required, and Convex refuses a deploy that adds a required field while rows lack it. So add the field as optional first, backfill a deadline for every row in that state with a migration, then make it required and add the timer in one deploy (run the backfill again just before, for rows that entered the state since). Then call `wakeTimerLoop` once, so the loop sees the deadlines it didn't set.

**What if I write a deadline myself?**
The loop only hears of a deadline from the library's own steps, and may be asleep until a later one, or fully asleep with none. A migration, an import or a seed that writes deadlines with the raw `db` calls `machines.wakeTimerLoop(ctx)` after, as the tea example's `seed.ts` does.

**Why does the app export `findDueTimers` and `deliverDueTimers`, when the component runs the loop?**
They read the app's tables, to find the rows due and step them, and a component can't read an app's tables. So the loop runs in the component, on its own Batch Worker, and calls those two in the app by handle, and the app installs one package and one component. `machines.defineFunctions()` registers both, and `functions: internal.machines` hands the catalog their references.

**How do I migrate a machine's rows?**
With a migration, like any Convex data ([the migrations component](https://www.convex.dev/components/migrations) helps). A migration that sets `state` goes round the machine on purpose: no guards, no effects, no history. Build it with Convex's own `internalMutation`, as the catalog's refuses that write, and give the lint rule's `eslint-disable` a reason. A row that lands in a state with a timer needs its deadline in the same write, and `wakeTimerLoop` after. [Using it in an existing app](#using-it-in-an-existing-app) walks through it.

**What if a row ends up somewhere it shouldn't?**
- A step threw: nothing commits, so the row is still where it was. Fix the bug and send the event again.
- A timer's step threw: the row stays in its state, overdue, and the loop tries it again after a backoff. `listFailingTimers` lists it with its error: an admin page can watch it as a query, and a cron can check it, as Let's Build It's `checkTimers` does. Fix the bug, then `retryFailingTimers` to try it straight away rather than at its next retry.
- Its stored state doesn't match its member (an import, or a deploy with schema validation off): `send` and `inspect` refuse it with `UNKNOWN_STATE` rather than hand a guard half a state. Fix it with a migration.
- It needs moving by hand: add an event for it, such as an admin's `RESET`, so the move is on the diagram and in history. A raw write works too, as a migration does, but it skips everything the machine does.
- It needs to go: `purge(ctx, id, { force: true })` deletes it from any state, its deadlines with it, and records that it was forced.

**Do two events on one row conflict?**
Convex can retry a mutation if a row it read changed while it ran. A query you ran 20 seconds earlier is a separate transaction. `send` checks the row as it is now. If you need to know whether it changed since you read it, see [the shared form pattern](#when-a-person-and-an-agent-edit-the-same-form). Within one mutation, await each `send` in turn.

**Can the UI and a chat tool use the same transitions?**
Yes. Call `inspect(ctx, id)` in a query for the caller. It returns `null` if the row is missing or none of their roles apply. An event with required input can show `needs_input`. Try [`inspect(ctx, id, [event])`](examples/business/convex/order/order.test.ts) to check its guards. The endpoint's version check runs separately, so the tool can get `stale` even after seeing `allowed: true`. When you call `trySend`, it checks the caller and guards again and returns ordinary refusals with reasons. An effect or a rollback link can still throw.

**How does the agent know what I changed?**
A subscribed UI sees saved edits. An agent already thinking about an earlier result needs fresh input. Have the host [subscribe to a query](https://docs.convex.dev/client/javascript) and pass changes to the agent, or have the agent read again before its next decision. If it only needs to know which fields changed, store a short summary such as “Shipping changed to pickup” with the edit. Return only what that caller may see. A direct patch to a plain field won't appear in machine history.

**Can I test a guard without a database?**
Yes. In the [booking example](examples/coordination/convex/booking/booking.ts), the guard reads capacity and counts the places taken. You can pass those two numbers to a plain function and test the last free place and a full slot without seeding any rows. Keep a `convex-test` case for which bookings count.

**How do I reset several fields when the shipping method changes?**
If pickup always drops the shipping address and quote, keep those fields in the delivery member of one state union. The effect returns the whole pickup state, so both fields disappear together. For independent lifecycles, [put two machines on the same row](examples/coordination/convex/kyc/parallel.ts). A [rollback link](examples/business/convex/order/fulfillment.ts) can make both steps succeed or fail together. Links run in order, so a later one can see earlier writes. They carry the event name and sender reference. Read any extra data from the sender's row.

**What does it cost?**
A simple `send` runs in your mutation. It reads the row and patches it if the state changes. History is on by default and adds one nested component mutation per recorded fact. An `ignore` link runs the receiver in a nested mutation so a refusal can roll back just that branch. These [nested calls](https://docs.convex.dev/api/interfaces/server.GenericMutationCtx#runmutation) share the transaction's limits and add server work without another client round trip.

`inspect` reads the row. Both `inspect` and `send` also pay for any reads your role checks and guards make.

A deadline lives on the row. A step that sets or moves a deadline can wake the loop by calling the component, which calls Batch Worker. Each time the worker calls `findDueTimers`, the query reads all timer failures in pages of 1,000 and checks each active timer's index. The worker checks again before sleeping.

The worker passes up to 25 due rows to `deliverDueTimers` in one mutation. Each delivery runs in a nested mutation so it can roll back independently. A full batch of simple, successful steps with history on makes 25 delivery calls and 25 history calls inside that mutation. Recording or clearing a failure takes another component call.

**What does history keep?**
For each recorded step you get the event name, the previous and next state kinds, the time and the sender (a role, `server`, a timer or a linked row). An ignored link can also record why the receiver refused it. History leaves out event payloads and snapshots of the row. Prune it with `pruneHistory`, or turn it off per machine.

**Where does auth go?**
In your app, as roles. Each role's check gets `ctx.auth` and the row, and runs before any guard. The component never sees auth: history records the role's name.

**How do I find rows in a state?**
`state.kind` is an ordinary field, so index it: `.index("by_state", ["state.kind"])`, or after another field, `["customer", "state.kind"]`.

**Are there limits?**
Links go 4 deep and 100 per step. Past either, the step fails. To tell more rows than that, see "A wide fan-out" under Patterns.

## Testing

`@convex-dev/state-machines/test` registers the component with [convex-test](https://docs.convex.dev/testing/convex-test), and has the helpers a machine's tests need:

```ts
import { advanceTime, leapTime, listWorkerJobs, register } from "@convex-dev/state-machines/test";

const t = convexTest(schema, modules);
register(t); // the component, as convex.config.ts installs it, with the Batch Worker the timers run on
await advanceTime(t, START_WITHIN_MS); // with vi.useFakeTimers(): runs the loop and every timer due on the way
await leapTime(t, COLLECT_WITHIN_MS); // a long wait in one jump, in which the loop wakes once
expect(await listWorkerJobs(t)).toEqual([]); // with no deadline pending, nothing is scheduled
```

`getInternalCtx(machines, ctx)` gives a test the internal ctx, for `server` events and purge, and `runLoopOnce(t)` runs the loop once at the current instant. `getInternalCtx` hands back the ctx after the catalog's `internalMutation` has already returned, so to test that a send which fails half done rolls back even when the caller catches the error, send inside `runAsInternal(machines, ctx, async (inner) => ...)`. [examples/tea](examples/tea/convex/tea.test.ts) tests each timer at its deadline and not before.

## Lint rules

`@convex-dev/state-machines/eslint` has four rules that keep the design intact when an agent is in a hurry: no optional fields beside a machine's state, no direct writes to its state (its deadlines included), no way round the internal brand, and a reason on any `eslint-disable` that turns one off. See [src/eslint](src/eslint/README.md).

```js
// eslint.config.js
import machines from "@convex-dev/state-machines/eslint";
import tseslint from "typescript-eslint";

const languageOptions = { parser: tseslint.parser, parserOptions: { projectService: true } };

export default [{ files: ["convex/**/*.ts"], languageOptions, ...machines.configs.recommended }];
```

With state fields that aren't machines yet, pass the list `defineMachines` has:

```js
export default [{ files: ["convex/**/*.ts"], languageOptions, ...machines.recommended({ notMachines: ["renewals.state"] }) }];
```

## Examples

- [examples/tea](examples/tea/README.md): the walkthrough above, a tea order and its three timers.
- [examples/lets-build-it](examples/lets-build-it/README.md): a bigger app on two linked machines, a kid's game project and its builds, with a 20-second watchdog, fallback models and refunds.
- [examples/business](examples/business/README.md): an order, a subscription, a document approval, a support ticket and an AI job queue.
- [examples/coordination](examples/coordination/README.md): a booking, a game lobby, scheduled publishing, KYC checks and delivery dispatch.
- [examples/timer-rig](examples/timer-rig): a rig that drives the timers hard on a real local backend (short timers, bursts, failing steps), for working on the library rather than learning from.

## Developing

```bash
npm install
npm run dev     # builds the package, and runs Let's Build It on a Convex deployment
npm run check   # build, typecheck, lint, every test, every example's diagrams, and the type-error probes
```

```
src/client/      the library: defineMachine, defineMachines, the diagrams, and its tests
src/component/   the stateMachines component: history, and the timers whose step is failing
src/eslint/      the lint rules and their tests
src/test.ts      @convex-dev/state-machines/test
examples/        the apps that install the package, and the timer rig
```
