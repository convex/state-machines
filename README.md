# Convex-native state machines, v4

Each machine's states are a Convex union in the app's schema, one member per state, tagged with `kind`, on a field named `state` (or `<name>State` when a row holds more than one machine). Nothing else about the machine is on the app's row. Its timers and history are two library tables the app spreads into its schema. The machine's rules are data, so the diagrams are drawn from the same definition the code runs.

v4 is v3 with the decisions from round 1 applied: three reviews (Fable, Astra/Codex and Muse, in `docs/reviews/round-1/`) and the ports of ten real scenarios, five in each of `scenarios-a/` and `scenarios-b/` (which are still on v3).

```bash
npm install
npm run check        # tsc on convex/, scripts/ and eslint-rules/; 63 tests; the lint rules and their 114 tests; the diagrams up to date
npm run diagrams     # rewrite docs/diagrams.md from the catalog
npx -p @mermaid-js/mermaid-cli@11 mmdc -i docs/diagrams.md -o docs/diagrams/diagram.md -e png   # the same, as PNGs
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3280 --local-site-port 3281      # a local backend
npx convex run seed:seed     # Mia, 40 credits: "Space cat game" built and edited once, "Maths quiz" not built yet
npx convex run --identity '{"subject":"<Mia's account ID>"}' projects:send '{"projectId":"<Maths quiz>","event":{"type":"BUILD"}}'
```

## The design on one page

Let's Build It is the example, as before. A **version** is one build: it owns the 20-second watchdog, tries fallback models and refunds when it fails. A **project**'s state follows its versions. The states are in `convex/states.ts`, unchanged from v3, and the schema spreads the library's tables in beside the app's:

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
    server: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} }, // the build pipeline, via sendServer
    project: { BUILD: {}, CANCEL: {} },                                          // only its project sends these
  },
  guards: { hasFallbackModel: "There's no other model left to try." },
  states: {
    start: { on: { BUILD: { to: "building", effect: "firstModel" } } }, // how a row is born
    building: {
      timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
      on: {
        SUCCEEDED: { to: "ready", effect: "finish", sends: [{ machine: "project", event: "BUILD_SUCCEEDED" }] },
        TIMED_OUT: { to: "timedOut", effect: "refundTimeout", sends: [{ machine: "project", event: "BUILD_FAILED" }] },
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
  links: {
    "project.BUILD_SUCCEEDED": { to: ({ row }) => row.projectId, payload: ({ id }) => ({ version: id }) },
  },
});
```

- **The union.** Each member has only its own state's data. `defineMachine` reads the states off the schema (the types from the data model, the runtime from the validators), and every state needs rules. `state.kind` takes an ordinary index.
- **A row is born by an event.** `create(ctx, fields, event)` runs the `start` entry's transition: its guards, and an effect that returns the first state with its data. A project is born by its owner's CREATE; a version by its project's BUILD, inside the project's step. A guarded list can pick the start state (the fixture `job` starts `waiting` if it has a retry time, else `queued`).
- **Events by who sends them.** A role (`owner: { EDIT: {...} }`), `server`, or another machine. A role is declared with the sentence a refused caller gets, and its check is in the second argument: the project's `owner` is the kid whose account the project is in. `send` runs the event's role check before any guard and refuses with that sentence. `sendServer` is for internal code: it skips role checks, and it's the only way to send `server` events, so a lint rule keeps it inside internalMutations. That's a check against mistakes; what stops a client is that internal functions can't be called from one. A machine's events arrive only by its links, and a timer's only from its timer.
- **Guards, with their "why not".** Named in the rules with the sentence a refused caller gets, async, and given `{ db, auth }`: a reader and who's asking, nothing else. A list of transitions is tried in order, and the first whose guards all pass runs.
- **Effects return the whole next state.** `{ kind: "ready", model, builtAt }`, typed as the member its transition enters, and checked at runtime: the wrong `kind` or anything the schema refuses is `WRONG_STATE`, naming the effect. Staying put returns the whole state too (`{ ...state, model }`), and a step that changes nothing writes nothing. Effects get the guarded db, so they write app data (the refund), never a machine's state.
- **Links are declared, and the library sends them.** `sends` names the machine and event; `links` has the code that finds the row (`to`, one ID or a list) and the payload. They run after the step is saved, so the receiver sees the sender's new state, and they're checked against the receiver's validator. The receiver's guards and effects get `from: { machine, id }`. If the receiver refuses, the whole mutation rolls back (`LINK_REFUSED`), unless the link says `onRefused: "ignore"`, which records the refusal in the sender's history. The project checks the version ID in BUILD_SUCCEEDED against `state.building`, so a stray version can't make itself current. Links stop at 8 deep and 100 per step.
- **Creating a row from a step.** A transition declares `creates: "version"`, and its effect calls the `create` it's given, which runs the child's start and returns its ID for the effect's state. An undeclared create, or a declared one that doesn't happen, is `UNDECLARED_CREATE`.
- **Timers** are events the clock sends, `after` a delay or `at` a required number field in the state's data. Their bookkeeping is a row in `machineTimers` (due time and scheduled job). One delivery: if its step throws, everything rolls back, the timer stays pending and its job shows as failed, in `inspect` and the dashboard, until an operator runs `machines:rearmTimer`. Leaving a state cancels its timers, and an `at` timer moves when its field does. Tested on convex-test, and once on a local backend: a build left alone timed out at 20 seconds, refunded its 9 credits and moved its project to `failed`.
- **History** is a row in `machineHistory` per step: event, from, to, and who sent it (`owner`, `server`, `timer`, or `version:<id>`), plus a timer's refusal or a link's ignored one.
- **The catalog.** `defineMachines(schema, [project, version])` in `convex/machines.ts` checks the machines together when it loads: every state field in the schema has exactly one machine, every link and create lines up, and no name is reserved. The write guard, the timer mutation and the diagrams take the machines from it.
- **The write guard.** The app's `mutation` and `internalMutation` get a db that can't write a machine's state, insert, replace or delete its rows, or touch the library's tables: a compile error that says why, `STATE_WRITE_OUTSIDE_MACHINE` at runtime, and the lint rules for casts. A row goes away by a transition to a `deleted` state (the project's DELETE), or by `remove(ctx, id)`, which cancels its timers and records it.
- **Duplicates stop at the boundary.** A client's mutation runs once, and `expectedState` refuses a click on a state that's gone. A provider that retries (a webhook, or the pipeline's action) sends its own event ID, and the endpoint keeps the ones it's seen in an app table. LBI's pipeline does that:

  ```ts
  export const report = internalMutation({
    args: { versionId: v.id("versions"), event: version.events.server, reportId: v.string() },
    handler: async (ctx, { versionId, event, reportId }) => {
      if (await ctx.db.query("reports").withIndex("by_reportId", (q) => q.eq("reportId", reportId)).unique()) return { status: "duplicate" as const };
      await ctx.db.insert("reports", { reportId });
      return await version.sendServer(ctx, versionId, event);
    },
  });
  ```
- **Data every state has** is a plain required field on the row, kept up to date by effects through the guarded db. Scenarios A's subscription repeated `plan` in seven of its states' members. On v4 it's `subscriptions: defineTable({ ..., plan, state: subscriptionState })`, the `otherPlan` guard reads `row.plan`, and CHANGE_PLAN's effect does `await ctx.db.patch("subscriptions", id, { plan: event.plan })` and returns the state it's in. The write guard only stops writes to `state`.
- **`inspect`** runs the same `decide` as `send`, without writing, for each event the caller's roles may send. It's reactive in a query, so the buttons change when anything a guard read changes.

## The API

```ts
// convex/schema.ts: the library's two tables, beside the app's
export default defineSchema({ ...machineTables, projects: defineTable({ ...fields, state: projectState }) });
// convex/project.ts: a machine on a table of that schema. The rules are data; the second argument is the code.
export const project = defineMachine(schema, rules, { callers, guards, effects, links });
// convex/machines.ts: every machine, checked together, and the timer mutation
export const machines = defineMachines(schema, [project, version], { timers: "machines:fire" });
export const fire = internalMutation({ args: timerArgs, handler: machines.fire });
// convex/functions.ts: the app's builders, whose db can't write a machine's state or delete its rows
export const mutation = customMutation(rawMutation, customCtx(machines.guard));

// rules:      { name, table, field?, callers?: { [role]: whyNot }, events: { [role | "server" | machine]: { [EVENT]: payload } },
//               guards?: { [name]: whyNot }, states: { start: { on }, [kind]: { label?, timers?, on? } } }
// a timer:    { [EVENT]: { after: ms } | { at: "requiredNumberField" } }
// on:         { [EVENT]: transition | transition[] }, a list tried in order
// transition: { to?, guard?, effect?, sends?: [{ machine, event, onRefused?: "rollback" | "ignore" }], creates?, label? }
// code:       callers: { [role]: (ctx, row) => boolean },  guards: { [name]: (ctx, { id, row, state, event, from }) => boolean },
//             effects: { [name]: async (ctx, { id, row, state, event, from, to, create }) => nextState },
//             links: { "machine.EVENT": { to: ({ db, id, row, state, next, event }) => id | id[], payload?: (same) => fields } }

await project.create(ctx, fields, event)               // a role's start event: done { id, to, created, sent } or rejected
await project.send(ctx, id, event, { expectedState? }) // a role's event: done { from, to, created, sent }, rejected { code, reasons } or stale
await version.sendServer(ctx, id, event)               // internal code: server events too, no role check (createServer, likewise)
await project.inspect(ctx, id, eventsToTry?)           // { kind, label, events this caller may send, timers }, or null
await project.remove(ctx, id)                          // delete the row, cancel its timers, record it
project.events.owner, version.events.server            // validators for an endpoint's args
await machines.rearmTimer(ctx, { machine, id, event }) // an operator retrying a timer whose delivery failed
// Errors are ConvexError({ code, message }): NOT_FOUND, INVALID_EVENT, UNKNOWN_STATE, WRONG_STATE, CONCURRENT_SEND,
// UNDECLARED_CREATE, LINK_REFUSED, LINK_DEPTH, LINK_BUDGET, UNKNOWN_MACHINE, STATE_WRITE_OUTSIDE_MACHINE
```

## The decisions, and what was rejected

Numbered as in the brief for v4. Reviewers' issue numbers are from their top-10 lists.

**Correctness**

1. **Deleting a machine's row** is refused by the types, the runtime guard and the lint rule, and the library's own tables are guarded the same way. Rows go through a `deleted` state or `remove()`, which cancels the timers of every machine on the row and records `remove` in their history. Rejected: v3's pass-through `delete`, which let an agent delete a building version and leave its project `building` forever with the credits gone (Fable 1, Muse 1).
2. **An `at` timer names a required number field.** The types (`{} extends Pick<M, F>` spots an optional field) and `defineMachine` both refuse an optional one. Rejected: v3's check, which took `v.optional(v.number())` and then crashed in `scheduler.runAt(undefined)` (Fable 2).
3. **`GuardCtx` is `{ db, auth }`**, and that's what guards and callers get. Rejected: v3's cast to a full query ctx, where `ctx.runQuery` type-checked and then crashed inside `inspect` (Fable 3, Astra 10, Muse, weak spots).
4. **Two sends on one ctx at once throw `CONCURRENT_SEND`.** The lock is taken before the first await and held through the step's links. An effect calling `send` hits it too, with the same advice. Rejected: letting both run, which Astra reproduced as a lost update: both read the row, both wrote (Astra 1).
5. **One machine per state field**, checked by the catalog. Rejected: v3's first-match search in `create`, where two machines could claim `rooms.state` with different rules (Astra 4).
6. **`send` checks what it's given at runtime:** `normalizeId(table, id)` (a malformed or other table's ID is `NOT_FOUND`), the payload against its event's validator (`INVALID_EVENT`, links included), and the stored state against the union (`UNKNOWN_STATE`). Effects' results are checked against their member too. Rejected: trusting the endpoint's validator, which an internal caller or a link doesn't have (Muse 3).
7. **`expectedState` compares with Convex's `compareValues`**, which handles bytes, bigints, NaN and key order. Deleted: `canonical()` and the FNV hash (Astra 2: different `ArrayBuffer`s compared equal, and a bigint threw).
8. **Reserved names:** `start`, `server`, `timer`, `app`, `remove` and `removed` can't name a role, machine, state, event or timer, and a role can't share a machine's name. Rejected: v3, where a machine named `server` silently changed meaning (Fable 10).
9. **Link limits:** 8 deep and 100 deliveries per top-level step, both rolling back. Tested with a cycle that ends at 5, one that runs away (`LINK_DEPTH`, every hop rolled back) and a fan-out to 50 and 101 rows. Rejected: v3's untested depth limit alone, which doesn't bound a fan-out (Astra and Muse, weak spots).

**Deleted**

10. **Request receipts.** No `requestId`, `payloadHash`, `duplicate` or hash. A client's mutation runs once, `expectedState` covers a stale double click, and a provider's retries are deduplicated at the boundary with its own ID (the `report` endpoint above, and its test). Rejected: receipts in history, which pruning silently expired and a 32-bit hash could confuse (Fable 6, Astra 5, Muse 5).
11. **Timer retries.** One delivery, no `attempt`, `error`, `stuck` or sub-transaction. A throwing step is a failed job; `inspect` shows the job's state, and `rearmTimer` schedules it again. Rejected: retrying a deterministic failure four times and then marking it stuck with no way back (Fable 5, Muse 4, Astra 7).
12. **Groups.** Gone, with no helper: the project's DELETE is written on each of its five states, which reads fine. Rejected: groups, whose diagram drew edges execution could never take (Astra 6, Fable 7, Muse 7).
13. **`ownership.json`**, its generator and its script. The lint rules find machine tables by the union's shape, and with types (convex/ is linted with them) by reading the app's `DataModel` (Fable's deletions, Muse 9).
14. **The `machineStore` component.** Replaced by two tables the app spreads into its schema, `machineTables`, written with `ctx.db` in the caller's transaction: no component calls, and the dashboard shows due times next to the rows. The app's rows stay clean. Rejected: the component (Muse 10: a component call per step, and a second schema world) and Fable's timers on the row, which breaks the rule that nothing but the state lives there. Astra would have kept the component.

**API**

15. **Links are declared once and the library sends them,** after the step is saved, to one row or many, with `onRefused` defaulting to `"rollback"`, an explicit `"ignore"` recorded in the sender's history, and `from` for the receiver. The diagram draws exactly these, and a declared link that's never sent can't happen. Rejected: v3's `sends: "project.X"` plus `send()` in the effect, where the two could disagree (Astra 8, Fable 4, scenarios A's change 2).
    *Changed:* `to` and `payload` are in the second argument's `links`, keyed `"project.BUILD_SUCCEEDED"`, rather than inline on the transition. TypeScript can't infer the rules' literal type when the object holds callbacks with untyped parameters: it falls back to the plain `Rules` type, the targets and effect names are lost, and the effects lose their types. I tried it in a prototype before building this. It's the same split guards and effects already have. Cost: one `to` per link name per machine, which branches on `event` or `state` when two transitions differ (the fixture `ping` does).
16. **Callers by role.** `callers: { owner: "why not" }` in the rules, the checks in the second argument (the same reason as links), `send` runs the role's check before any guard, and `inspect` lists only the events the caller's roles pass. `server` events go through `sendServer`, kept inside internalMutations by a lint rule.
    *Changed:* `sendServer` also takes a role's events, without the check, so internal code with no identity can act for the system: the seed builds and edits with it. `createServer` is its twin for `create`.
17. **A row is born by an event,** through the `start` entry: guards, and an effect that picks the state and its data. A row with two machines is born by one event that both take (the fixture lamp's INSTALL). All starts are decided before any effect runs, so a refusal leaves nothing half done.
    *Changed:* inside an effect, a row is created with the `create` the effect is given, not `version.create`: the effect needs the new ID for its own state, and the step's lock refuses a nested top-level call.
18. **Effects return the whole next state**, `{ kind, ...data }`, checked against the transition's target at runtime and in the types. Rejected: partial updates and a library-owned `kind`, whose type holes the scenarios found twice (Muse 6, scenarios A's change 1 and B's problem 6).
19. **Data every state has is a plain required field**, as above. Rejected: a library feature for it (scenarios A's change 5): the write guard already leaves app fields to effects.
20. **An explicit catalog** replaces registration by import, and fails if anything is missing (Astra 7, Fable 8, Muse's deletions).

And one kept as it was: **the optional-field lint rule.** Astra (9) and Muse (9) called it data-modelling policy rather than machine correctness, and that's right. It stays an error, with a required reason on any disable, because "a state needs more data, so add an optional field next to the union" is the first mistake agents make, and the disable's reason puts the decision in the diff.

## Not supported

| | What to do instead |
| --- | --- |
| Parallel regions | Two machines on one row, each on its own `<name>State` field (the fixture lamp's `powerState` and `colorState`), born by the same event |
| History states | A second machine on the row for the interruption, or the state to go back to in the data, with a guarded transition per target |
| Entry and exit effects | Do the work in the effect of each transition in or out. Timers are already armed on entry and cancelled on exit |
| `always` (eventless) transitions | A guarded list on the event that leads there |
| Compound states, and shared transitions | Write the transition on each state |
| An event from several kinds of sender | Two event names, one per sender |
| A typed sender's ID | `from.id` is a string: put a typed ID in the payload (LBI's `version: v.id("versions")`) |
| Different `to` per transition for one link | One `to` per link name: branch on `event` or `state` |
| Creating rows in a start transition | Its row doesn't exist yet: create them from the first step after |
| Pruning history, or turning it off | It's an ordinary table indexed by `(machine, subject)`: prune it from an internal mutation |
| Invoking a service | A step is one mutation. Its effect schedules an action, the state says the call is out, and the action reports back through an internalMutation with `sendServer` (`projects.report`) |

## The library's size

`convex/lib/machine.ts` is 1,027 lines (v2 1,697, v3 1,057), and `lib/mermaid.ts` is 95 (v3 140). Its lines are longer than v3's, though: formatted the same way (prettier, 150 columns) it's 1,136 against v3's 1,030. What went is around it: v3 also needed the `machineStore` component (157 lines and its generated code), `timers.ts`, and `ownership.ts` with `ownership.json`. The app's machine files are 229 lines (project 145, version 84), against v3's 242.

## Layout

```
convex/
  states.ts             the two unions: projectState, versionState
  schema.ts             the library's tables, then accounts, projects, versions and reports
  lib/machine.ts        the library: machineTables, defineMachine, defineMachines, the write guard, checkLinks
  lib/mermaid.ts        stateDiagram and linkedDiagram, from manifests
  machines.ts           the catalog, the timer mutation and rearmTimer
  functions.ts          the app's guarded mutation and internalMutation
  project.ts, version.ts  the two machines: their rules, then the code behind them
  projects.ts           endpoints: createProject, send, report, nextSteps, versionSteps, addCredits, get, history
  seed.ts               seed and reset
  fixtures/             test-only tables and machines (lamps, jobs, rooms, guests, pings, vaults), not deployed
  letsBuildIt.test.ts   34 tests: the lifecycle, the watchdog, LBI's bugs, roles, validation, links, the reviewers' reproductions
  machine.test.ts       24 tests: births, timers, effects, roles, expectedState, links and their limits, remove, the checks
  writeGuard.test.ts    5 tests: the runtime write guard
  types.check.ts        34 compile-time probes: each @ts-expect-error must be an error, and each was read to fail for its reason
eslint-rules/           the lint rules and the schema check (see its README)
scripts/diagrams.ts     writes docs/diagrams.md from the catalog (--check to verify)
docs/diagrams.md        the generated Mermaid; docs/diagrams/ has the same as PNGs
docs/reviews/round-1/   the three reviews of v3
scenarios-a/, -b/       the ten scenarios, ported to v3. They import v3's library and component, so they don't build against v4 until they're re-ported, and the root's checks and lint skip them
```
