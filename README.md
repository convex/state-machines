# Convex-native state machines, v5

Each machine's states are a Convex union in the app's schema, one member per state, tagged with `kind`, on a field named `state` (or `<name>State` when a row holds more than one machine). Nothing else about the machine is on the app's row. Its timers and history are two library tables the app spreads into its schema. The machine's rules are data, so the diagrams are drawn from the same definition the code runs.

v5 is v4 with the decisions from round 2 applied: three reviews of v4 (Fable, Astra/Codex and Muse, in `docs/reviews/round-2/`), and three findings from porting five scenarios onto v4. Round 1's reviews of v3 are in `docs/reviews/round-1/`.

```bash
npm install
npm run check        # tsc on convex/, scripts/ and eslint-rules/; 77 tests; the lint rules and their 102 tests; the diagrams up to date
npm run diagrams     # rewrite docs/diagrams.md from the catalog
npx -p @mermaid-js/mermaid-cli@11 mmdc -i docs/diagrams.md -o docs/diagrams/diagram.md -e png   # the same, as PNGs
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3290 --local-site-port 3291      # a local backend
npx convex run seed:seed     # Mia, 40 credits, and two projects the server imported for her: prints their IDs
npx convex run --identity '{"subject":"<accountId>"}' projects:send '{"projectId":"<Space cat game>","event":{"type":"BUILD"}}'   # as Mia
npx convex run projects:report '{"versionId":"<its version>","event":{"type":"SUCCEEDED"},"reportId":"r1"}'   # the pipeline
```

## The design on one page

Let's Build It is the example, as before. A **version** is one build: it owns the 20-second watchdog, tries fallback models and refunds when it fails. A **project**'s state follows its versions. The states are in `convex/states.ts`, and the schema spreads the library's tables in beside the app's:

```ts
export default defineSchema({
  ...machineTables, // machineTimers and machineHistory: only the library writes them
  accounts: defineTable({ name: v.string(), credits: v.number() }),
  projects: defineTable({ accountId: v.id("accounts"), name: v.string(), nextNumber: v.number(), state: projectState }),
  versions: defineTable({ projectId: v.id("projects"), /* ... */ state: versionState })
    .index("by_project_state", ["projectId", "state.kind", "number"]),
});
```

The version's rules, then the code behind the names in them (`convex/version.ts`, labels and two refunds left out):

```ts
export const version = defineMachine(schema, {
  name: "version",
  table: "versions",
  events: {
    server: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} }, // the build pipeline, from an internalMutation
    project: { BUILD: {}, CANCEL: {} },                                          // only its project sends these
  },
  guards: { hasFallbackModel: "There's no other model left to try." },
  states: {
    start: { on: { BUILD: { to: "building", effect: "firstModel" } } }, // how a row is born
    building: {
      timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
      on: {
        SUCCEEDED: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED", onRefused: "ignore" }] },
        TIMED_OUT: { to: "timedOut", effect: "refundTimeout", sends: [{ machine: "project", event: "BUILD_FAILED", onRefused: "ignore" }] },
        TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel" }, // no `to`: stays building
        CANCEL: { to: "cancelled", effect: "refundCancel" },
        // FAILED, like TIMED_OUT
      },
    },
    ready: {}, failed: {}, timedOut: {}, cancelled: {},
  },
}, {
  guards: { hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined },
  effects: {
    firstModel: async () => ({ kind: "building", model: MODELS[0] }),
    tryNextModel: async (_ctx, { state }) => ({ ...state, model: nextModel(state.model)! }),
    finish: async (_ctx, { state }) => ({ kind: "ready", model: state.model, builtAt: Date.now() }),
  },
  links: { "project.BUILD_SUCCEEDED": { targets: ({ row }) => row.projectId } },
});
```

- **The union.** Each member has only its own state's data. `defineMachine` reads the states off the schema (the types from the data model, the runtime from the validators), and every state needs rules. `state.kind` takes an ordinary index. A stored state is checked against its member, data and all, before a guard sees it.
- **A row is born by an event.** `create(ctx, fields, event)` runs the `start` entry's transition: its guards, and an effect that returns the first state with its data. A project is born by its owner's CREATE, or by the server's IMPORT (the seed); a version by its project's BUILD, inside the project's step. A start neither sends nor creates, so every machine on a row is born before any step can touch it.
- **Events by who sends them.** A role (`owner`), `server`, another machine, or a timer. A role is declared with the sentence a refused caller gets, and its check is in the second argument, given `{ id, row }`. `send` always runs it before any guard, from internal code too: nothing acts as a role it isn't, and history's `by` is who sent it. A machine's events arrive only by its links, and a timer's only from its timer.
- **The internal brand.** `server` events, server start events and `purge` need the ctx of the app's `internalMutation`, which `machines.internal` brands with a symbol only the library holds. Clients can't call internal functions, so however a call is spelled (a destructured `send`, a builder renamed to look internal), a public function can't reach them: a type error at the call, and `INTERNAL_ONLY` at runtime.
- **Guards, with their "why not".** Named in the rules with the sentence a refused caller gets, async, and given `{ db, auth }`: a reader and who's asking, nothing else. A list of transitions is tried in order, and the first whose guards all pass runs. Only the last item may be unguarded, and the diagram numbers them: `[1. retriesLeft]`, `[else]`.
- **Effects return the whole next state.** `{ kind: "ready", model, builtAt }`, typed as the member its transition enters, and checked at runtime (`WRONG_STATE`). Another state's fields are a type error, from a spread too. Staying put returns the whole state (`{ ...state, model }`), and a step that changes nothing doesn't write the row. Effects get the guarded db, so they write app data (the refund), never a machine's state.
- **Links are declared, and the library sends them.** `sends` names the machine, the event and what a refusal does; `links` has the code that finds the rows (`targets`: an ID, or a list, `[]` for none) and a payload per target. They run after the step is saved, so the receiver sees the sender's new state, and the receiver's guards and effects get `from: { machine, id }`: the project's `isItsBuild` is `from.id === state.building`. `onRefused: "ignore"` lets the step stand when the receiver says no (its role check, a state that doesn't take the event, a guard) or its row is gone, and records it. A receiver that throws, a payload its validator refuses, or a target that isn't an ID of its table (`LINK_TARGET`) fails the mutation either way. `"rollback"` throws `LINK_REFUSED`. A link in a timer's step, however far down, can't roll back: nobody would receive the error. Links stop at 8 deep and 100 per step. Every link in Let's Build It ignores: a version ending is its own fact, and its refund must land.
- **Creating a row from a step.** A transition declares `creates: { machine: "version", event: "BUILD" }`, and its effect calls the `create` it's given, which runs the child's start and returns its ID for the effect's state. Creating anything else, by any other event, or not creating what's declared, is `UNDECLARED_CREATE`.
- **Timers** are events the clock sends, `after` a delay or `at` a required number field in the state's data, kept as a row in `machineTimers`. Leaving a state cancels its timers. Staying keeps them, and the fired timer's own step arms it again from now, so a timer whose transition stays put is periodic. `to` its own state is a re-entry, which restarts every `after` timer. An `at` timer moves when its field does. A timer its state refuses is spent, and recorded. One delivery: if its step throws, everything rolls back, the timer stays and its job shows as failed. `machines:overdueTimers` lists every timer past due with its job's state, and `machines:rearmTimer` delivers one again.
- **History** is a row in `machineHistory` per fact, in `_creationTime` order, with a `kind`: `step`, `refused` (a timer), `ignored` (links a step let stand) or `purged`. `history: false` on a machine drops the `step` rows, and the other three are always written. `machines:pruneHistory` deletes old rows, 500 at a time.
- **Deleting.** A business deletion is a transition into a final state (the project's DELETE). `purge(ctx, id)` is for operators and internal code: it deletes a row whose machines are all in final states (or any, with `{ force: true }`), every timer on it, and records it. `ctx.db.delete` on a machine's table is refused.
- **The catalog.** `defineMachines(schema, [project, version], { timers })` in `convex/machines.ts` checks the machines together when it loads, and lists every problem at once: every state field has one machine, every link and create lines up, no rollback in a timer's chain. The builders, the timer mutation and the diagrams take the machines from it.
- **The builders.** The app's `mutation` and `internalMutation` (`convex/functions.ts`) get a db that can't write a machine's state, insert, replace or delete its rows, or touch the library's tables: a compile error that says why, `STATE_WRITE_OUTSIDE_MACHINE` at runtime, and the lint rules for casts. And a machine call that throws fails the mutation even if the handler catches it: the builder throws it again when the handler returns, so a step's half-done writes never commit.
- **Duplicates stop at the boundary.** A client's mutation runs once, and `expectedState` refuses a click on a state that's gone (it compares values, so it can't see a round trip back to the same state). A provider that retries sends its own event ID, and the endpoint keeps the ones it's seen in an app table, as `projects.report` does.
- **Data every state has** is a plain required field on the row, kept up to date by effects through the guarded db. The write guard only stops writes to `state`.
- **Reusing a transition** is a constant spread into each state: `const cancellable = { CANCEL: { to: "failed", effect: "cancel" } } as const`, then `on: { ...cancellable, START: ... }`. `as const` keeps its literal types; the effect is typed for every state it's spread into, and the diagram draws one edge from each (the fixture `job`).
- **`inspect`** runs the same `decide` as `send`, without writing, for each event the caller's roles may send to the row, and validates any event it's given the way `send` does. It doesn't list start-only events like CREATE. An event with a payload is tried without one: a guard that reads the payload makes it `needs_input`, and the rest answer. It's reactive in a query. Role checks are for events, not reads: every Let's Build It query checks ownership itself.

## The API

```ts
// convex/schema.ts: the library's two tables, beside the app's
export default defineSchema({ ...machineTables, projects: defineTable({ ...fields, state: projectState }) });
// convex/project.ts: a machine on a table of that schema. The rules are data; the second argument is the code.
export const project = defineMachine(schema, rules, { callers, guards, effects, links });
// convex/machines.ts: every machine, checked together; the timer mutation; overdueTimers, rearmTimer and pruneHistory
export const machines: Machines<typeof schema> = defineMachines(schema, [project, version], { timers: internal.machines.fire });
export const fire = internalMutation({ args: timerArgs, handler: machines.fire });
// convex/functions.ts: the app's builders. Their db can't write a machine's state, and the internal one's ctx has the brand.
export const mutation = customMutation(rawMutation, machines.guard);
export const internalMutation = customMutation(rawInternalMutation, machines.internal);

// rules:      { name, table, field?, history?: false, callers?: { [role]: whyNot }, labels?: { [EVENT]: words },
//               events: { [role | "server" | machine]: { [EVENT]: payload } }, guards?: { [name]: whyNot },
//               states: { start: { on }, [kind]: { label?, timers?, on? } } }
// a timer:    { [EVENT]: { after: ms } | { at: "requiredNumberField" } }
// on:         { [EVENT]: transition | transition[] }, a list tried in order
// transition: { to?, guard?, effect?, sends?: [{ machine, event, onRefused: "rollback" | "ignore" }], creates?: { machine, event } }
// code:       callers: { [role]: (ctx, { id, row }) => boolean },  guards: { [name]: (ctx, { id, row, state, event, from }) => boolean },
//             effects: { [name]: async (ctx, { id, row, state, event, from, to, create }) => nextState },
//             links: { "machine.EVENT": { targets: ({ db, id, row, state, next, event }) => id | id[], payload?: ({ ...same, target }) => fields } }

await project.create(ctx, fields, event)               // done { id, from: "start", to } or rejected
await project.send(ctx, id, event, { expectedState? }) // done { from, to }, rejected { code, reasons } or stale
await project.inspect(ctx, id, eventsToTry?)           // { kind, label, events this caller may send, timers }, or null
await project.purge(ctx, id, { force? })               // internal ctx only: a row in a final state, its timers, recorded
project.events.owner, project.startEvents.owner        // validators for an endpoint's args: a row's events, and its start events
// Errors are ConvexError({ code, message }): NOT_FOUND, INVALID_EVENT, INTERNAL_ONLY, UNKNOWN_STATE, WRONG_STATE, NOT_FINAL, CONCURRENT_SEND,
// UNDECLARED_CREATE, LINK_REFUSED, LINK_TARGET, LINK_DEPTH, LINK_BUDGET, UNKNOWN_MACHINE, STATE_WRITE_OUTSIDE_MACHINE
```

## The decisions, and what was rejected

Numbered as in the brief for v5, then the scenario ports' three. Reviewers' issue numbers are from their round-2 reviews.

**Correctness**

1. **Every link says what a refusal does.** `onRefused` is required, as a type error that lands on the transition and a `defineMachine` error. A timer's links can't roll back, and the catalog follows a timer's links through every machine they reach and refuses a rollback anywhere in that chain, because a rollback two hops down wedges the timer just the same. Let's Build It's four links all ignore. (Fable 2 and 5a; Muse 5a and 7; Astra P1 2 and 5a.) Rejected: v4's default of rollback, which the example got wrong three times out of four; Astra's call to keep that default for links outside timers, as a default is a decision nobody wrote down; and Muse's "required only on timer and final transitions", which is two rules where one will do.
2. **A machine step that throws fails the mutation, caught or not.** The catalog's customizations remember a failed step on the transaction's db, and convex-helpers' `onSuccess`, which runs when the handler returns, throws it again. (Astra P1 3.) Rejected: only documenting it, as agents catch errors; and a sub-transaction per step (`ctx.runMutation`), which costs a function call per step and takes the step out of the caller's transaction. Only the app's builders do this: `t.run` and the raw builders don't.
3. **Timers.** A stay-put step re-arms its own `after` timer from now; `to` its own state restarts every `after` timer; a timer its guards refuse is spent and always recorded as `refused`. An `at` timer that fired is spent unless its step moved its field: its time has passed, and arming it again would fire it in a loop. `machineTimers` has a `by_due` index for `overdueTimers` (pending, failed, or missing once Convex drops the job's record after 7 days), each step reads a row's timers once, and `rearmTimer` stays. (Fable 1, Muse 2 and 13, Astra P2 6.) Rejected: arming a refused timer again (a guard that refuses for good would fire it forever), and recording a failed delivery on the timer row (the failed step rolls back, so it can't).
4. **One privileged boundary: the internal brand.** `machines.guard` and `machines.internal` are the two customizations, and the second adds a module-private symbol. `createServer` and `sendServer` merged into `create` and `send`. A role's event always runs its check, so the seed creates projects by a server start event, IMPORT, and building one is Mia's to do, with her identity (the commands above). The lint rule `server-sends-in-internal` is deleted, not kept as a warning: the type error comes at the same moment, at the call, and says how to fix it. (Fable 5 and 5c, Astra P1 4 and 5c, Muse 3 and 5c.) Rejected: the lexical rule as the boundary, which a destructured method or a renamed builder got past; and v4's role bypass from internal code, which agents would reach for whenever a check is in the way.
5. **Deleting.** `purge` replaces `remove`: internal only, final states only unless forced, every timer row for the subject by index prefix (whatever state or machine left it), and a `purged` row in each machine's history. (Astra's section 2, Fable 2 and 3, Muse 3.) Rejected: v4's `remove()`, which any public mutation could call, which wedged a project whose rollback link pointed at the removed version, and which couldn't clean up a row whose state a refactor had renamed.
6. **History.** On by default, `history: false` per machine, diagnostics always, a `kind` column, `pruneHistory`, and one write per row, never insert-then-patch. `app`, `remove` and `removed` aren't reserved any more. (Section 6 of all three, where Mike asked for the switch; Fable 8; Muse 6 and 12.)
   *Changed:* no per-transaction counter. The brief expected `_creationTime` to tie within a transaction. It doesn't: on a local backend, ten history rows written in one mutation got ten increasing values (Convex steps it to the next float on every insert), and convex-test adds 0.001. So v5 writes each row when its fact happens: a step's row as the step is saved, before its links run, and an `ignored` row after them. `_creationTime` is then the order things happened, the sender before what its links did, with no extra column. Writing the step's row after its links, as the brief had it, would have put each link's row before the step that sent it, which is what a counter would then have had to undo.
7. **Creating rows.** A start can't send or create, so a birth has no links to order: decide every start, run every start effect, insert the row, then begin every machine's timers and history. That makes Astra's duplicate timers on a two-machine row and Muse's start link clobbering its creator impossible to write. `creates` names its start event, and `create` enforces it. (Astra P1 1, Muse 1, Astra on the diagram.)
   *Changed:* the brief's third phase, delivering start links, is gone with start links.
8. **Validation.** The stored state against its member (`UNKNOWN_STATE`); `inspect`'s events as `send` checks them; and at definition, a payload field named `type`, two members with one kind, a name that isn't a plain identifier, and an unguarded item before the end of a list. A link's target must be an ID of its receiver's table (`LINK_TARGET`). The catalog's checks and the links' are one list. (Muse's section 2, and 4, 5 and 17; Astra P2 7; Fable 4.)

**API**

9. **Links.** The `links` map stays, as TypeScript can't infer the rules' literal type with callbacks inside them. Its resolver is `targets`, `payload` runs per target, the sender's row is read once per step, and `from` is the sender: the version's ID payload is gone. (Fable 5b, Muse 5b and 12, Astra P2 5 and 5b.)
   *Not done:* checking a link's payload against its receiver's event in `defineMachines`. A machine's type keeps the declared type of its `links`, where `payload` returns any fields, so by the time the catalog sees it the actual return type is gone. Keeping it means inferring the implementation as a third type parameter, which changes how every callback is contextually typed and moves effects' errors off their own line. With identity in `from`, Let's Build It has no payloads left, and a wrong one is `INVALID_EVENT` on its first delivery. Astra's typed per-link contracts were rejected for the same reason, and for the import cycles they'd need.
10. **Simpler.** Results are `{ status, from, to }` and `create`'s ID: history is the record (Muse 9). `schema-check.ts` is gone (Muse). One label per event, in `labels` (Fable 6). The linked diagram is machines as boxes, with creates and links as labelled arrows; each machine's diagram numbers its lists (Astra, Muse, Fable). `checkLinks`, `stateFields`, `fail` and `RESERVED` aren't exported, and `implementation` can't be replaced (Muse 10). Callers get `{ id, row }` (Muse 14). `inspect` hides start-only events and runs the guards that don't read a payload (Fable 11, Muse 15).
    *Changed:* the timer mutation is a typed reference, `internal.machines.fire`, without splitting modules. The cycle is TypeScript inferring the catalog's type from a reference typed by the catalog's own module, so `machines` has its type written out, `Machines<typeof schema>`, and that's the whole fix (Fable 10, Muse 11).
11. **Let's Build It.** All links ignore; `isItsBuild` compares `from.id`; `get`, `history`, `nextSteps` and `versionSteps` check ownership (Astra's and Muse's section 2). Every bug test still runs, and the stray-version test is inverted: the version ends, the project refuses, and the refusal is recorded.

**From the scenario ports**

12. **Start events aren't row events.** `project.events.owner` is what an existing project takes, and `project.startEvents.owner` what one is born by; `send` and `inspect` are typed the same way, so CREATE on an existing row is a type error. Two machines on one row still each declare their shared start event: declaring it once would mean one machine's rules reaching into the other's, which costs more than it saves.
13. **Reusing a transition is a constant, not a feature.** A fragment spread into states keeps its literal types with `as const` (without it, `to` widens to `string` and the rules' check says so), its effect is narrowed to those states, and the diagram draws every expanded edge. A type probe and the fixture `job` test it. Groups stay deleted.
14. **Exact effect results, for the fields that matter.** An effect's return type refuses every other state's fields, so `{ ...state, kind: "queued" }` from a state with `retryAt` is a compile error that names the field. A field no state has, brought in by a spread, is still only caught at runtime (`WRONG_STATE`): TypeScript has no exact types, and the full check needs the implementation as a type parameter (see 9).

Kept as they were: the optional-field lint rule (an error, with a required reason on any disable), the one-step-per-transaction lock, and `rearmTimer`.

## Not supported

| | What to do instead |
| --- | --- |
| Parallel regions | Two machines on one row, each on its own `<name>State` field (the fixture lamp's `powerState` and `colorState`), born by the same event |
| History states | A second machine on the row for the interruption, or the state to go back to in the data, with a guarded transition per target |
| Entry and exit effects | Do the work in the effect of each transition in or out. Timers are already armed on entry and cancelled on exit |
| `always` (eventless) transitions | A guarded list on the event that leads there |
| Compound states, and shared transitions | A constant spread into each state's `on`, with `as const` |
| An event from several kinds of sender | Two event names, one per sender |
| A typed sender's ID | `from.id` is a string: compare it with an ID the receiver holds (`isItsBuild`), or `ctx.db.normalizeId` it |
| Different `targets` per transition for one link | One per link name: branch on `event` or `state` |
| Sending or creating from a start transition | Send from the row's first step after it's born, or let the creator's effect do the work |
| A periodic `at` timer | Move its field in the step that handles it, or use `after` |
| Catching a machine's error and carrying on | The builders throw it again when the handler returns. Check first what you can (a row that may be gone), and return a rejection |
| An effect calling `ctx.runMutation` | Its nested mutation has its own ctx, outside the step's lock, and could step the row under the step. Use `sends` |
| Invoking a service | A step is one mutation. Its effect schedules an action, the state says the call is out, and the action reports back through an internalMutation (`projects.report`) |

## Changes from v4

- `sendServer` and `createServer` are `send` and `create` with the internal ctx; a role's check always runs.
- `remove` is `purge`: internal, final states unless forced, state-agnostic.
- `onRefused` is required, and a timer's chain can't roll back. Let's Build It's links all ignore.
- A link's `to` is `targets`, which must be IDs of the receiver's table; `payload` runs per target.
- `creates: { machine, event }`; a start can't send.
- `labels` replaces each transition's `label`.
- Results lose `sent` and `created`.
- History has a `kind` and `reasons`, `history: false` and `pruneHistory`.
- A stay-put timer is periodic, `to` its own state restarts `after` timers, a refused timer is recorded; `overdueTimers`, `jobState`, and a `by_due` index.
- `events` are a row's events; `startEvents` the ones it's born by.
- An effect's result can't carry another state's fields; the stored state is checked against its member.
- Callers get `{ id, row }`; `inspect` validates its events, hides start-only ones and answers what it can without a payload.
- The builders use `machines.guard` and `machines.internal` as customizations, and fail a mutation whose handler caught a machine's error.
- The timer mutation is a typed reference. `server-sends-in-internal` and `schema-check.ts` are deleted.

## The library's size

`convex/lib/machine.ts` is 1,246 lines (v4 1,031, v3 1,057), and `lib/mermaid.ts` is 86 (v4 95). Formatted the same way (prettier, 150 columns) it's 1,418 against v4's 1,148. The growth is round 2's fixes: the brand, purge, the operator's two queries, periodic timers, the rethrow, the timer-chain check and the validation gaps, less what went (the `sent` and `created` plumbing, `sendServer`, `createServer`, `remove`). Around it, the app's machine files are 249 lines (v4 229), the rest of the app 304 (288), the lint rules 792 (918) with 671 lines of tests (804), and the library and app tests 2,363 (1,893), most of the growth being round 2's reproductions.

## Layout

```
convex/
  states.ts             the two unions: projectState, versionState
  schema.ts             the library's tables, then accounts, projects, versions and reports
  lib/machine.ts        the library: machineTables, defineMachine, defineMachines and the write guard
  lib/mermaid.ts        stateDiagram and linkedDiagram, from manifests
  machines.ts           the catalog, the timer mutation, and the operator's overdueTimers, rearmTimer and pruneHistory
  functions.ts          the app's guarded mutation and internalMutation
  project.ts, version.ts  the two machines: their rules, then the code behind them
  projects.ts           endpoints: createProject, send, report, nextSteps, versionSteps, addCredits, get, history
  seed.ts               seed and reset
  fixtures/             test-only tables and machines (lamps, jobs, polls, rooms, guests, pings, vaults) and bad writes, not deployed
  letsBuildIt.test.ts   38 tests: the lifecycle, the watchdog, LBI's bugs, roles, reads, validation, links, purge, the seed, the reproductions
  machine.test.ts       33 tests: births, timers, effects, roles, expectedState, links and their limits, purge, pruning, the checks, diagrams
  writeGuard.test.ts    6 tests: the runtime write guard, the internal boundary, and a caught error
  types.check.ts        compile-time probes: each @ts-expect-error must be an error, and each was read to fail for its reason
eslint-rules/           the lint rules (see its README)
scripts/diagrams.ts     writes docs/diagrams.md from the catalog (--check to verify)
docs/diagrams.md        the generated Mermaid; docs/diagrams/ has the same as PNGs
docs/reviews/           round 1 (of v3) and round 2 (of v4)
scenarios-a/, -b/       ten scenarios, ported to v3 and being re-ported. The root's checks and lint skip them
```
