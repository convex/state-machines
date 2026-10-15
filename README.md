# Convex-native state machines, v3

Each machine's states are a Convex union in the app's schema, one member per state, tagged with `kind`, on a field named `state` (or `<name>State` when a row holds more than one machine). Nothing else about the machine is on the app's row: no rev, no timer, no history. The machine definition holds only the rules: which events each state takes and from whom, its timers, guards and effects, and its links to other machines.

```bash
npm install
npm run check        # tsc on convex/, scripts/ and eslint-rules/; 50 tests; the lint rules and their 98 tests; diagrams up to date
npm run diagrams     # rewrite docs/diagrams.md from the machines
npx -p @mermaid-js/mermaid-cli@11 mmdc -i docs/diagrams.md -o docs/diagrams/diagram.md -e png   # the same, as PNGs
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3270 --local-site-port 3271       # a local backend
npx convex run seed:seed     # Mia, 40 credits: "Space cat game" built and edited once, "Maths quiz" not built yet
npx convex dashboard         # the tables, on the local deployment
```

## The design on one page

Let's Build It is the example, as in v1 and v2. A **version** is one build: it owns the 20-second watchdog, tries fallback models and refunds when it fails. A **project**'s state follows its versions. The version's states are in `convex/states.ts`, on `versions.state` in the schema:

```ts
export const versionState = v.union(
  v.object({ kind: v.literal("building"), model: v.string() }),
  v.object({ kind: v.literal("ready"), model: v.string(), builtAt: v.number() }),
  v.object({ kind: v.literal("failed"), model: v.string(), error: v.string(), refunded: v.number() }),
  v.object({ kind: v.literal("timedOut"), model: v.string(), refunded: v.number() }),
  v.object({ kind: v.literal("cancelled"), refunded: v.number() }),
);
```

Its rules and code are in `convex/version.ts` (labels and two effects left out):

```ts
export const version = defineMachine(
  {
    name: "version",
    table: "versions", // on `state`, the default
    initial: "building",
    events: {
      server: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} }, // the build pipeline
      project: { CANCEL: {} }, // only the project machine's links
    },
    guards: { hasFallbackModel: "There's no other model left to try." },
    states: {
      building: {
        timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
        on: {
          SUCCEEDED: { to: "ready", effect: "finish", sends: "project.BUILD_SUCCEEDED" },
          FAILED: { to: "failed", effect: "refundFailure", sends: "project.BUILD_FAILED" },
          TIMED_OUT: { to: "timedOut", effect: "refundTimeout", sends: "project.BUILD_FAILED" },
          TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel" }, // no `to`: stays building
          CANCEL: { to: "cancelled", effect: "refundCancel" },
        },
      },
      ready: {}, failed: {}, timedOut: {}, cancelled: {}, // no rules: final
    },
  },
  {
    guards: { hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined },
    effects: {
      tryNextModel: async (_ctx, { state }) => ({ model: nextModel(state.model)! }),
      finish: async (_ctx, { row, state, send }) => {
        send(project, row.projectId, { type: "BUILD_SUCCEEDED" });
        return { model: state.model, builtAt: Date.now() };
      },
      refundTimeout: async (ctx, { row, state, send }) => {
        send(project, row.projectId, { type: "BUILD_FAILED" });
        return { model: state.model, refunded: await refund(ctx, row) };
      },
    },
  },
);
```

- **The union.** Each member has only its own state's data, so a `timedOut` version always has `refunded`, and only `ready` has `builtAt`. `defineMachine` reads the states off the schema (the types from the data model, the runtime from the validators), and every state in the union must have rules. Adding a state is adding a member, and `tsc` lists what it still needs. `state.kind` takes an ordinary index.
- **Events, by who may send them.** `public` events are what endpoints take (`project.publicEvents` is their validator). `server` events need the ctx of the app's `internalMutation` in `convex/functions.ts`: from any other ctx it's a compile error, and `SERVER_EVENT` at runtime, so the pipeline's SUCCEEDED can't come from a browser. Events under a machine's name (`project: { CANCEL: {} }`) only arrive by that machine's links. Callers sending them get `INVALID_EVENT`.
- **Timers are events the clock sends.** `TIMED_OUT: { after: BUILD_TIMEOUT_MS }` fires 20 seconds after `building` is entered. `{ at: "retryAt" }` fires at a time in the state's own data, and moves when an effect changes that field. `on` handles a timer like any other event, guards and lists included, and a state can have several (the fixture `job` has a heartbeat deadline and a 60-second limit). Leaving a state cancels its timers and staying put keeps them, so TRY_FALLBACK keeps the first deadline. A delivery runs its step in a sub-transaction: if the refund throws, the step rolls back and the timer tries again after 1, 2, 4 and 8 seconds, then it's marked stuck. Tested on convex-test, and once on a local backend: a build left alone timed out at 20 seconds, refunded 9 credits and moved its project to `failed`.
- **Guards, with their "why not".** A guard is declared with the sentence a refused caller gets, and its code goes in the second argument. Guards are async and read-only: their db has no write methods. A list of transitions is tried in order, and the first whose guards all pass runs. Otherwise the send returns `{ status: "rejected", code: "guard_blocked", reasons }`, or `not_accepted` with a reason like `"Edit it" isn't possible while Building. It's possible from Ready.`
- **Effects return the next state's data.** `finish` returns `{ model, builtAt }`, typed as `ready`'s member because that's where its transition goes, and the library writes `{ kind: "ready", model, builtAt }`. An effect gets `state` and `event` narrowed to where it runs, and `to`. A transition with no `to` stays put, and its effect returns only what changes (`tryNextModel` returns `{ model }`). The library owns `kind`, so returning `...state` works too. Effects get the app's guarded db: they write app data (the refund), never a machine's state, their own included.
- **Links.** `finish` tells the project with `send(project, row.projectId, ...)`, which its transition declares as `sends: "project.BUILD_SUCCEEDED"`. The project's CREATE declares `creates: "version"`, and its effect calls `version.create`. Links run after the sender's row is saved, in the same transaction. If the receiver refuses one (it's in the wrong state, or a guard says no), the refusal comes back in the result's `sent` and goes in the receiver's history if it keeps one, and the sender's step stands. A link to a deleted row is refused the same way, without the history. Anything that throws still rolls back every machine. `send` also takes a list of IDs, so a fan-out is a query in the effect. A chain deeper than 8 links throws `LINK_DEPTH`.
- **`create` in a declared start state.** `initial` lists the states a row may start in (one, or several, like the fixture `job`'s `["queued", "waiting"]`), with their data. `create` checks every machine's state on the row and arms their timers. Inside an effect, the transition must declare `creates` (`UNDECLARED_CREATE`).
- **`expectedState` for stale clicks.** The page sends back the state it showed. If the row's state differs in any field, the send returns `{ status: "stale" }` and nothing runs. With history on, a `requestId` makes a retry return `{ status: "duplicate", from, to }` instead of running twice, and reusing one for another event throws `REQUEST_ID_REUSED`.
- **The `machineStore` component** keeps what the library needs that isn't the state: each row's pending `timers` (due time, scheduled job, attempt, last error) and its `history`, one row per step (event, from, to, who sent it, a refusal's reason, any payload fields the machine picks, and a request ID with a hash of its event, which is the receipt). On the row, every timer retry would rewrite the document pages read, and v2's `timer.job` had to be optional because a row has no ID until it's inserted. `history.keep` caps how many steps each row keeps, and old receipts go with them.
- **`inspect`.** `version.inspect(ctx, id)` runs the same `decide` as `send`, without writing, for every public and server event. It returns whether each is allowed (or `"needs_input"` when it has a payload and none was given), where it goes and why not, and the pending timers. In a query it's reactive, so the buttons change when anything a guard read changes, and a button the page offers is the step the server takes (LBI #635).
- **Groups.** The union is flat. A group names states that share transitions: the project's `hasApp` (`ready`, `editing`) takes DELETE for both, and `editing`'s own DELETE wins, because an edit in flight has to be cancelled.
- **The write guard and the lint rules.** The app's `mutation` and `internalMutation` get a db that can't write `projects.state` or `versions.state`, or insert or replace those rows: a compile error that says why, and `STATE_WRITE_OUTSIDE_MACHINE` at runtime, through casts too. The lint config refuses the raw builders from `_generated/server`. The rules in `eslint-rules/` refuse a write to a state field (through `ctx.db as any` too) and an optional field next to a union, and `schema-check.ts` checks the real validators for the second. Their README lists what each one misses. A dashboard edit or an import can still write anything.

## The API

```ts
// convex/machines.ts, once: the library bound to the schema
export const { defineMachine, publicCtx, serverCtx, timer } =
  machinesFor(schema, { store: components.machineStore, timers: "timers:fire" });
// convex/functions.ts: the app's builders. Only internalMutation's ctx can send server events.
export const mutation = customMutation(rawMutation, customCtx(publicCtx));
export const internalMutation = customMutation(rawInternalMutation, customCtx(serverCtx));
// convex/timers.ts, on the raw internalMutation. It must import every machine that has timers.
export const fire = internalMutation({ args: timerArgs, handler: timer });

const machine = defineMachine(rules, implementation);
// rules:          { name, table, field?, initial, events: { public?, server?, [machine]? }, guards?: { [name]: whyNot }, groups?, states }
// a state:        { label?, timers?: { [EVENT]: { after: ms } | { at: field } }, on?: { [EVENT]: transition | transition[] } }
// a transition:   { to?, guard?, effect?, sends?: "machine.EVENT", creates?: "machine", label? }
// a group:        { label?, states, on? }
// implementation: { guards: { [name]: (ctx, { id, row, state, event }) => boolean },
//                   effects: { [name]: async (ctx, { id, row, state, event, to, send }) => nextData },
//                   history?: { keep?, payload?: (event) => fieldsToKeep } }

await machine.create(ctx, doc);                                      // the new row's ID
await machine.send(ctx, id, event, { requestId?, expectedState? });  // done { from, to, created, sent }, duplicate, rejected { code, reasons } or stale
await machine.inspect(ctx, id, eventsToTry?);                        // { kind, label, events, timers }, or null
machine.publicEvents, machine.serverEvents                           // validators for an endpoint's args
machine.manifest                                                     // the rules and the schema's states, as data
checkLinks(manifests)                                                // the links across machines that don't line up
stateDiagram(manifest), linkedDiagram(manifests)                     // Mermaid, from lib/mermaid.ts
// Errors are ConvexError({ code, message }): NOT_FOUND, INVALID_EVENT, SERVER_EVENT, SEND_IN_EFFECT, UNDECLARED_SEND,
// UNDECLARED_CREATE, NOT_A_START, UNKNOWN_MACHINE, LINK_DEPTH, NO_HISTORY, REQUEST_ID_REUSED, STATE_WRITE_OUTSIDE_MACHINE
```

## Decisions, and what was rejected

A1, B2 and so on are gaps from the v2 stress tests' lists (next section), and "A's ticket" is one of their scenarios.

1. **States on `state` or `<name>State`, tagged `kind`.** Rejected: v1's states declared in the machine, because the schema didn't show them and its field mixed app data with bookkeeping; v2's free names (`stage`, `build`, `status`), because fixed names let the types, the lint rules and the schema check find a machine's field with no config; v2's whole-row unions, so an effect's data can only land in the state (v2 needed `BAD_EFFECT_DATA` at runtime to keep it off the app's fields) and the library and lint rules have one shape to handle. Cost: the names are fixed, and the state is one level down (`row.state.kind`).
2. **No rev and no timer on the row, and `expectedState` instead of `expectedRev`.** Rejected: v2's opt-in `rev` and a `timer` in each timed state's data. A rev moves on every step (in B's dispatch, three location pings made the driver's DELIVER a conflict), and a timer's retries rewrote the row. Cost: comparing values can't see a round trip. A click from a page that showed `ready` on v1 is still accepted after an edit fails and the project is back on `ready` with v1. That's usually what you'd want, but it isn't a version check.
3. **Timers' bookkeeping, history and receipts in a component.** Rejected: fields on the row, and app tables. Cost: a step makes up to three component calls (the receipt, timers when it enters or leaves a timed state, and history), the row doesn't say when it will time out (`inspect` does), and a deleted row's history stays.
4. **Events grouped by sender.** Rejected: v2's `events` and `receives`, where anything not from a machine was public. Every outside sender in B (webhooks, scheduled jobs, follow-ups) was a public caller, and KYC's first draft let a user approve their own identity check (B2). Cost: `server` is a `Symbol.for(...)` mark on the ctx. It catches mistakes, not code that sets it on purpose.
5. **Timers are events, `after` a delay or `at` a field, several per state.** Rejected: v2's one `after: { ms, to, effect }` per state, and a due-time function. 5 of A's 12 timed states needed their due time from their data, timeouts had to choose (A7), and a field name is data, so the diagrams can say "at retryAt". Cost: the due time must be a number field in the state's data. A timer fires once: if its guards refuse it, it's spent (and recorded, with history), and the state waits for another event.
6. **Effects return the next state's data, and a partial when staying put.** Rejected: effects writing the row (v1), and v2's whole member when staying put, where `...state` failed at runtime (B3). Returned data lets the types check each target and lets the write guard refuse every other write, effects' included. Cost: an effect used by transitions to two states returns either member and must look at `to`. Only the schema catches the wrong one, when it's written, with Convex's own validator message.
7. **Links are declared on the transition and sent by the effect.** `finish` declares `sends: "project.BUILD_SUCCEEDED"` and calls `send(project, row.projectId, { type: "BUILD_SUCCEEDED" })`. The declaration is data, so the manifest, the diagrams and `checkLinks` see the links without running anything. The call is where the target and the payload are known: any rows the effect found, after it decided. Four checks hold the two together:
   - Types: `send`'s event must be one the target declares from this sender, with its payload, and the ID must be from the target's table.
   - `defineMachine`: `sends` must read `"machine.EVENT"`, and a transition with `sends` or `creates` must have an effect.
   - At the call: `send` throws `UNDECLARED_SEND` if the transition doesn't declare it or the target doesn't receive it from this machine, `create` throws `UNDECLARED_CREATE`, and `machine.send` inside an effect throws `SEND_IN_EFFECT`.
   - `checkLinks`, in a test and in `npm run diagrams`: every `sends` names an event its target receives from the sender, every received event is sent by someone, and every `creates` names a machine.

   Rejected: v2's `sends: { machine, event, to: "stage.building" }`, sent by the library, which only reached an ID on the sender's row before the step and carried no payload (A4, B1: 4 of B's 5 scenarios needed a side channel); and links in code alone, which nothing could draw or check. Cost: two places to keep in step. A declared link the code never sends passes every check, and an undeclared send fails only when its path runs, so the tests have to reach it.
8. **A refused link is returned, not thrown.** Rejected: v2's `LINK_REJECTED`, which rolled the sender back, so receivers had to accept every event in every state (A's ticket clocks, B's lobby), and in B's lobby one refused link left a player unable to leave a finished match (B5). Cost: a refusal is nobody's error. It's in the sender's `sent` and in the receiver's history if it keeps one (the version doesn't), so two machines can disagree quietly.
9. **`create` starts a row in any declared start state, with its data.** Rejected: v2's one data-less initial state, which made A's ticket send its clocks START after `create`. Not built: an effect or a first event on `create` (B9). Cost: what creating needs (spending credits, checking capacity) happens in the endpoint or in the effect that creates, outside the machine's guards. And any mutation may call `create`: only effects are checked against `creates`.
10. **Guards are named, and their "why not" is data.** Rejected: guard functions inline in the rules, which nothing could list or draw. Cost: the reason is fixed text, so it can't say how many credits the kid has.
11. **A flat union, with groups for shared transitions.** Rejected: v1's nested names (`"ready.idle"`). Entering a state means choosing one member, so a group can't be a target. Cost: no compound states, history states or parallel regions (below).
12. **One timer mutation, named by path, and machines found by import.** Rejected: a typed `internal.timers.fire`, because each machine's type would depend on `internal`, which depends on every machine. Cost: `convex/timers.ts` must import every machine with timers. If it misses one, that machine's deliveries throw `UNKNOWN_MACHINE` and nothing retries them. `create` on a row with several machines needs each one loaded too.
13. **The write guard in three places: types, runtime and lint.** Rejected: convention, as in v1, where nothing stopped app code writing the state. The agent-proofing notes in each of A's five scenarios name the same two temptations: an optional field next to the union, and a direct write to the state. Cost: it only covers code built with `./functions`. The dashboard, imports and the raw builders (which lint flags) still write anything.

## The v2 stress tests' gaps

v2 was stress-tested on ten scenarios, in `scenarios-a/README.md` (A, five scenarios, gaps A1 to A11) and `scenarios-b/README.md` (B, five more, gaps B1 to B11) in `../convex-native-v2`. They were removed from this repo in 93a65cf. In the table, "A, jobs" means a scenario's own write-up rather than the gap list.

| Gap | Where | v3 |
| --- | --- | --- |
| A timer's due time can't come from the state | A1, B6 | Fixed: `{ at: "field" }` |
| A timer has one target and no guard, and a state has one timer | A7, B6 | Fixed: timers are events, with guarded lists, several per state |
| A heartbeat re-enters its state to restart the timer | A, jobs | Fixed: an `at` timer, and a stay-put effect that moves its field |
| Lists of transitions don't type-check | A2, B4 | Fixed: each item is checked, a misspelled option included |
| `sends` reaches only an ID on the sender's row, before the step | A4, B1 | Fixed: the effect's `send` takes any IDs, so a fan-out is a query |
| Links carry no payload, and the sender is a plain string | A4, B11 | Fixed for payloads, typed like any event. The receiver isn't told who sent it: put that in the payload |
| A refused link throws, so receivers accept everything | A4, A10, B5 | Fixed: returned (and recorded, with history), and the sender stands |
| No events only the system may send | B2 | Fixed: `server` events |
| A stay-put effect returns the whole member, and `...state` fails | B3 | Fixed: a partial, and the library owns `kind` |
| `create` only inserts, in one data-less initial state | A5, B9 | Partly: any declared start state, with its data and timers, for every machine on the row. Still no effect or first event on `create`: send one after it, in the same mutation |
| A step can't return what its effect made | B8 | Partly: `created` and `sent` are on the result, and nothing else |
| Groups can't stay put | A10 | Fixed: a group's transition with no `to` takes a partial. Checked with a probe; no test in the repo covers it |
| The diagrams misdraw | A3 | Fixed: "after 20 seconds", "at retryAt", and a state in two groups drawn once |
| Effects and endpoints have different ctx types | A, order | Fixed: both get `MutationCtx`, the guarded db |
| Manifests are stored per version, only by `create` | A9 | Gone: v3 stores no manifests |
| Type errors are long | A11 | Better: a transition's mistake is reported on that property and ends in a sentence (`ready has data, so entering it needs an effect that returns it`). A missing state is still about 1,000 characters, with `Property 'cancelled' is missing` on its second line |
| Data every state has (`plan`, `approverId`) | A6 | Open. Repeat it in each member with a shared spread. Staying put no longer copies it, but moving still does |
| One guard for a whole event | A8 | Open. Name it on each transition |
| Entry and exit effects, and history states | B7, B10 | Open. See below |
| What the rules read is app data (`round`, `providerEventAt`, stock) | A, doubts | Open. The write guard only protects the state |
| Any mutation can `create` a child | A, approval | Open. `creates` is only checked inside an effect |
| Data that changes every few seconds | B, dispatch | A pattern: its own table, keyed by the row's ID. The lint rule's message says so now |

## What's not supported

| | What to do instead |
| --- | --- |
| Parallel regions | Two machines on one row, each on its own `<name>State` field (`lamps.powerState` and `lamps.colorState` in the fixtures). A guard can read the other one off `row`. Regions that react to each other aren't modelled |
| History states | A second machine on the row for the interruption (B's KYC suspension took 2 transitions that way, against 10), or the state to go back to in the data, with a guarded transition per target |
| Entry and exit effects | Do the work in the effect of each transition in or out. Timers are already armed on entry and cancelled on exit. A count of rows in a state is a guard that counts them, not a counter |
| `always` (eventless) transitions | A guarded list on the event that leads there, so it picks the final target itself |
| Compound states | Groups share transitions, but a group can't be a target and has no initial state and no timers |
| Invoking a service or an actor | A step is one mutation. Its effect schedules an action and the state says the call is out, and the action reports back with a `server` event through an `internalMutation` (`projects.report` is that endpoint). A child is a row of another machine (`creates`) |
| A row that is itself the union | Gone in v3: put the union on `state` |

## Layout

```
convex/
  states.ts             the two unions: projectState, versionState
  schema.ts             accounts, projects and versions, each machine on `state`, indexed by state.kind
  lib/machine.ts        the library: machinesFor, defineMachine, create, send, inspect, timers, links, the write
                        guard, checkLinks and manifests (1,057 lines; v2's was 1,697)
  lib/mermaid.ts        stateDiagram and linkedDiagram, from manifests
  lib/letsBuildIt.ts    the example's numbers: costs, the 20-second timeout, the models
  machines.ts           the library bound to this schema and the machineStore component
  functions.ts          the app's guarded mutation and internalMutation
  timers.ts             the one timer mutation, timers:fire
  project.ts            the project machine: its rules, then the code behind its guards and effects
  version.ts            the version machine
  projects.ts           endpoints: createProject, send, report, nextSteps, versionSteps, addCredits, get, history
  seed.ts               seed and reset
  machineStore/         the component: history (with the receipts) and timers
  fixtures/             test-only tables and machines (lamps, jobs, rooms, guests) and raw writes, not deployed
  letsBuildIt.test.ts   29 tests: the lifecycle, the watchdog, LBI's bugs, transactions, links, receipts
  machine.test.ts       17 tests: start states, timers, staying put, who may send what, links, diagrams
  writeGuard.test.ts    4 tests: the runtime write guard
  types.check.ts        26 compile-time probes: each @ts-expect-error must be an error
eslint-rules/           the lint rules, ownership.json and the schema check (see its README)
scripts/diagrams.ts     writes docs/diagrams.md (--check to verify)
docs/diagrams.md        the generated Mermaid; docs/diagrams/ has the same as PNGs
scenarios-a/, -b/       v2's ten scenarios, being ported to v3. Until that lands, their READMEs describe v2
```
