# Convex-native state machines, v6

Each machine's states are a Convex union in the app's schema, one member per state, tagged with `kind`, on a field named `state` (or `<name>State` when a row holds more than one machine). Nothing else about the machine is on the app's row. Its timers and history are two library tables the app spreads into its schema. The machine's rules are data, frozen into a manifest at load: the diagrams draw the manifest, and the runtime runs it.

v6 is v5 with round 3 applied: three reviews of v5 (Fable, Astra/Codex and Muse, in `docs/reviews/round-3/`), the scenario ports onto v5, and one ask from them (`created` on a step's result). It's the converging pass: every confirmed bug fixed with its reproduction as a test, five features deleted, one mechanism changed, and a library smaller than v5's.

```bash
npm install
npm run check        # tsc on convex/, scripts/ and eslint-rules/; 92 tests; the lint rules and their 111 tests; the diagrams up to date
npm run diagrams     # rewrite docs/diagrams.md from the catalog
npx -p @mermaid-js/mermaid-cli@11 mmdc -i docs/diagrams.md -o docs/diagrams/diagram.md -e png   # the same, as PNGs
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3300 --local-site-port 3301      # a local backend
npx convex run seed:seed     # Mia (subject "mia"), 40 credits, and two projects the server imported for her: prints their IDs
npx convex run --identity '{"subject":"mia"}' projects:send '{"projectId":"<Space cat game>","event":{"type":"BUILD"}}'   # as Mia
npx convex run projects:report '{"versionId":"<its version>","event":{"type":"SUCCEEDED"},"reportId":"r1"}'   # the pipeline
```

## The design on one page

Let's Build It is the example. A **version** is one build: it owns the 20-second watchdog, tries fallback models and refunds when it fails. A **project**'s state follows its versions. The states are in `convex/states.ts`, and the schema spreads the library's tables in beside the app's:

```ts
export default defineSchema({
  ...machineTables, // machineTimers and machineHistory: only the library writes them
  accounts: defineTable({ subject: v.string(), name: v.string(), credits: v.number() }).index("by_subject", ["subject"]),
  projects: defineTable({ accountId: v.id("accounts"), name: v.string(), nextNumber: v.number(), state: projectState }),
  versions: defineTable({ projectId: v.id("projects"), /* ... */ state: versionState })
    .index("by_project_state", ["projectId", "state.kind", "number"]),
});
```

The version's rules, then the code behind the names in them (`convex/version.ts`, two refunds left out):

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
        TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel" }, // no `to`: stays building, same deadline
        CANCEL: { to: "cancelled", effect: "refundCancel" },
        // FAILED, like TIMED_OUT
      },
    },
    ready: {}, failed: {}, timedOut: {}, cancelled: {}, // final: no events
  },
}, {
  guards: { hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined },
  effects: {
    firstModel: async () => ({ kind: "building", model: MODELS[0] }),
    tryNextModel: async (_ctx, { state }) => ({ ...state, model: nextModel(state.model) ?? state.model }),
    finish: async (_ctx, { state }) => ({ kind: "ready", model: state.model, builtAt: Date.now() }),
  },
  links: { "project.BUILD_SUCCEEDED": ({ row }) => row.projectId, "project.BUILD_FAILED": ({ row }) => row.projectId },
});
```

- **The union.** Each member has only its own state's data. `defineMachine` reads the states off the schema (the types from the data model, the runtime from the validators), and every state needs rules: `{}` is a final state, and `on: {}` is refused. `state.kind` takes an ordinary index. A stored state is checked against its member, data and all, before a guard sees it. `model` is a union of literals made from one const, `MODELS`, so the list, its order and the type are one thing.
- **A row is born by an event.** `create(ctx, fields, event)` runs the `start` entry's transition: its role check, its guards, and an effect that returns the first state with its data. A start neither sends nor creates, so every machine on a row is born before any step can touch it. Machines sharing a row take the same start events from the same senders, which the catalog checks.
- **Events by who sends them.** A role (`owner`), `server`, another machine, or a timer. A role is declared with the sentence a refused caller gets, and its check (in the second argument) gets `{ id, row }`. `send` always runs it before any guard, from internal code too. A machine's events arrive only by its links, and carry no payload: the receiver reads the sender's row by `from.id`. A timer's events come only from its timer.
- **The internal brand.** `server` events, server start events, `purge` and the library's own functions (`deliver`, `rearmTimer`, `overdueTimers`, `pruneHistory`) need the ctx of an internal mutation built with `machines.internal`, which brands it with a symbol only the library holds. However a call is spelled, a public function can't reach them: a type error at the call, and `INTERNAL_ONLY` at runtime.
- **Guards, with their "why not".** Named in the rules with the sentence a refused caller gets, given `{ db, auth }`: a reader and who's asking. A list is tried in order; only its last item may be unguarded, and the diagram numbers them: `[1. retriesLeft]`, `[else]`.
- **Effects return the whole next state, from inputs they can't change.** `{ kind: "ready", model, builtAt }`, typed as the member its transition enters, checked at runtime (`WRONG_STATE`), and another state's fields are a type error. The row, state and event an effect gets are frozen copies, typed `Readonly`, so `state.n++` is a type error and throws rather than hiding the change from the comparison that decides whether to write. Effects get the guarded db, so they write app data (the refund), never a machine's state, and no `runMutation` or `runQuery`: a nested function would run outside the step.
- **Links are declared, and the library sends them.** `sends` names the machine, the event and what a refusal does. `links` has the code that finds the rows: IDs (typed), a list, or `[]`, read on the row as it is when that link runs. They run after the step is saved, and the receiver's code gets `from: { machine, id }`. `"ignore"` steps the receiver in its own sub-transaction (`ctx.runMutation` on the catalog's delivery mutation): whatever the receiver does (refuses, has its own rollback link refused, throws), its writes are undone, the sender's step stands, and the sender's history records why as `ignored`. `"rollback"` steps the receiver inline: a refusal throws `LINK_REFUSED`, so both steps happen or neither does. A timer's transitions send with `ignore`. A row that isn't an ID of the receiver's table is `LINK_TARGET` either way. Links stop at 8 deep and 100 per step.
- **Creating rows from a step.** A transition declares `creates: { machine: "version", event: "BUILD" }`, and its effect calls the `create` it's given, once or more, which runs the child's start and returns its ID. Creating anything else, or not creating what's declared, is `UNDECLARED_CREATE`; a create that fails fails the mutation even if the effect catches it. The step's result lists what it created, by table: `{ status: "done", from, to, created: { versions: [id] } }`.
- **Timers** are events the clock sends, `after` a finite delay above 0 or `at` a required number field in the state's data, kept as a row in `machineTimers`. Leaving a state cancels its timers. Staying keeps them, and the fired timer's own step arms it again from now, so a timer whose transition stays is periodic. An `at` timer moves when its field does, and a fired one whose field didn't move is spent. A timer its state refuses is spent, and recorded. One delivery: if its step throws, it all rolls back, the timer stays and its job shows as failed, until `rearmTimer`.
- **History** is a row in `machineHistory` per fact, in `_creationTime` order, with a `kind`: `step`, `refused` (a timer), `ignored` (an `ignore` link's receiver refused or failed) or `purged`. `history: false` on a machine drops the `step` rows; the other three are always written. `pruneHistory` deletes old rows, 500 at a time.
- **Deleting.** A business deletion is a transition into a final state (the project's DELETE). `purge(ctx, id)` is for operators and internal code: it deletes a row whose machines are all in final states (or any, with `{ force: true }`), every timer on it, and records it. `ctx.db.delete` on a machine's table is refused.
- **The catalog.** `defineMachines(schema, [project, version], { deliver })` checks the machines together at load, every problem at once: every state field has one machine, every link and create lines up, siblings start alike. Until a machine is in a catalog, all its methods throw.
- **The builders.** The app's `mutation` and `internalMutation` (`convex/functions.ts`) get a db that can't write a machine's state, insert, replace or delete its rows, or touch the library's tables: a compile error that says why, `STATE_WRITE_OUTSIDE_MACHINE` at runtime, and the lint rules for casts. The raw db underneath is in a module-private `WeakMap`, out of app code's reach. And a machine call that throws once its step has begun writing fails the mutation even if the handler catches it; one that throws before (`NOT_FOUND`, `CONCURRENT_SEND`) is an ordinary error.
- **Duplicates stop at the boundary.** A client's mutation runs once. A provider that retries sends its own event ID, and the endpoint keeps the ones that took effect, as `projects.report` does.
- **`inspect`** runs the same `decide` as `send`, without writing, for each event the caller's roles may send, and returns `null` if none passes. An event whose payload has required fields is `needs_input` (with no `to`) until the page supplies one to try. It reads the timer rows, not their jobs, so a page doesn't re-run on every job transition. It predicts the role check and the transition; it can't foresee an effect, a create or a rollback link failing.

## The API

```ts
// convex/schema.ts: the library's two tables, beside the app's
export default defineSchema({ ...machineTables, projects: defineTable({ ...fields, state: projectState }) });
// convex/project.ts: a machine on a table of that schema. The rules are data; the second argument is the code.
export const project = defineMachine(schema, rules, { callers, guards, effects, links });
// convex/machines.ts: every machine, checked together, and the library's internal functions
export const machines: Machines<typeof schema> = defineMachines(schema, [project, version], { deliver: internal.machines.deliver });
export const deliver = internalMutation({ args: deliveryArgs, handler: machines.deliver }); // timers, and `ignore` links
// convex/functions.ts: the app's builders. Their db can't write a machine's state; the internal one's ctx has the brand.
export const mutation = customMutation(rawMutation, machines.guard);
export const internalMutation = customMutation(rawInternalMutation, machines.internal);

// rules:      { name, table, field?, history?: false, callers?: { [role]: whyNot }, guards?: { [name]: whyNot },
//               events: { [role | "server" | machine]: { [EVENT]: payload } }, states: { start: { on }, [kind]: { timers?, on? } } }
// a timer:    { [EVENT]: { after: ms } | { at: "requiredNumberField" } }
// on:         { [EVENT]: transition | transition[] }, a list tried in order
// transition: { to?, guard?, effect?, sends?: [{ machine, event, onRefused: "rollback" | "ignore" }], creates?: { machine, event } }
// code:       callers: { [role]: (ctx, { id, row }) => boolean },  guards: { [name]: (ctx, { id, row, state, event, from }) => boolean },
//             effects: { [name]: async (ctx, { id, row, state, event, from, to, create }) => nextState },
//             links: { "machine.EVENT": ({ db, id, row, state, next, event }) => id | id[] }

await project.create(ctx, fields, event)    // done { id, from: "start", to } or rejected { code, reasons }
await project.send(ctx, id, event)          // done { from, to, created } or rejected { code, reasons }
await project.inspect(ctx, id, eventsToTry?) // { kind, events this caller may send, timers }, or null
await project.purge(ctx, id, { force? })    // internal ctx only: a row in a final state, its timers, recorded
project.events.owner, project.startEvents.owner // validators for an endpoint's args
project.results.send                        // validators for its `returns`: create, send and inspect
// Thrown: ConvexError({ code, message }). Refusals: NOT_ALLOWED, NOT_ACCEPTED, GUARD_BLOCKED. A wiring mistake is a plain Error at load.
```

## The decisions, and what was rejected

Numbered as in the brief for v6. Reviewers' numbers are from their round-3 reviews.

**Bugs, each with a regression test from its reproduction**

1. **The raw db can't be reached from app code.** v5 kept it at `Symbol.for(...)`, an own property of the guarded db, so a public mutation could write a state through it. It's now a module-private `WeakMap`, and the runtime's internals (the code, `apply`) are in another, so the machine object has nothing but its API. (Fable 3.2, Muse 2.) Rejected: a plain `Symbol()` property, which `Object.getOwnPropertySymbols` lists.
2. **Effects can't lose an update by changing their input.** Callers, guards, effects and links get frozen copies, typed `Readonly`, and the step compares with the copy it handed out. (Astra 3.2.) Rejected: types alone, which a cast or a nested array gets past.
3. **The rethrow, narrowed and closed.** A step records its failure only once it has begun writing (a flag set before the first effect, per call, so a second send's `CONCURRENT_SEND` doesn't see the first's), and every failed `create` inside an effect is recorded, caught or not. The rule is in `send`'s doc comment. Both halves are tested through the app's builders: a handler that catches `NOT_FOUND` and `CONCURRENT_SEND` commits its own write; one that catches a step that wrote, or a parent whose effect catches its child's failed birth, fails. (Fable 3.1, Muse 5a, Astra 3.1.) Rejected: Astra's call to keep every thrown error fatal, as an error before anything was written leaves nothing half done, and Convex developers expect to catch it.
4. **`after` is finite and above 0, and a computed `at` time finite,** at definition and before scheduling (`WRONG_STATE`). (All three.)
5. **Effects get no `runMutation` or `runQuery`,** in `AppCtx` and at runtime. (All three.) And the README's claim that a sub-transaction takes a step out of its caller's transaction was wrong: Convex documents `ctx.runMutation` from a mutation as a sub-transaction of the same transaction, rolled back on its own if it throws (Astra). Decision 22 now uses exactly that.
6. **`on: {}` is a definition error;** a final state is written `{}`. (Fable 3.3.)
7. **Machines sharing a row take the same set of start events from the same senders,** compared as sets, so a guarded list is one event. (Fable 3.4, Astra 3.5, Muse 3.3.) That also means a birth has one sender, so the runtime lost its per-machine `sender`. Rejected: comparing payload validators too (a mismatch is `INVALID_EVENT` at the birth, before anything is written).
8. **`creates` aren't charged to the link budget.** A created row can't cascade, as a start can't send or create. (Fable 3.5.)
9. **`inspect` returns `null` when no role passes, and reads timer rows, not jobs;** `overdueTimers` has the job state. (Fable 2 and 3.10, Muse 2.)
10. **`deliver`, `rearmTimer`, `overdueTimers` and `pruneHistory` need the internal brand,** like `purge`. (Muse 3.4.) *Changed:* `overdueTimers` is now a mutation, as the brand is on the internal mutation builder's ctx and it reads the clock, which a query subscription would never advance (Fable 3.11).
11. **Every method, `inspect` included, throws until its machine is in a catalog.** (Fable 2, Muse 2.) It's a plain `Error`, as it's a wiring mistake, not a caller's answer.
12. **A link reads the sender's row fresh for each link,** so a second link sees what the first did to a sibling machine on the row. (Muse 3.2.)
13. **Errors.** A client-visible error is `ConvexError({ code, message })` with no state's data and no other row's ID (`UNKNOWN_STATE` no longer prints the state; `LINK_REFUSED` names the machine, not the row). Definition and wiring mistakes are plain `Error`s. Codes are all upper case, refusals included: `NOT_ALLOWED`, `NOT_ACCEPTED`, `GUARD_BLOCKED`. (Muse 3.5, Fable 13.)
14. **Let's Build It teaches no bugs.** Report dedupe is keyed by the version and the report ID and recorded only when the step is done, so a refused report's retry runs; no `!` on a row that can be gone (a purged project's version times out with `refunded: 0`); `model` is a union of literals from `MODELS`; `createProject` finds the account by the identity's `subject`, with no `accountId` argument; the unused indexes are gone; every endpoint in `projects.ts` and `seed.ts` has `returns` (`project.results.*` for the library's shapes); `history` returns `{ kind, event, from, to, by, at }`. (Muse 3.6, 3.7, 10, 11.) `versionSteps` went with inspect's job state: overdueTimers is where a failed timer shows.
15. **Lint holes.** The optional-field rule looks inside arrays' items and unions' members, and refuses `v.any()` and `v.record` on a machine's table. The write rule reports a call it can't read (spread arguments, and with types a value whose type allows any field) instead of passing it. (Muse 12.)

**Deletions**

16. **Re-entry.** `to` its own state is a definition error and a type error: "leave `to` out to stay put; for a new deadline, move an `at` timer's field". A self-loop in the diagram now always means stay. The periodic stay-put timer stays. (Fable 3.6, and the diagram ambiguity all three found.)
17. **Link payloads.** A link carries its event and `from`. `links` is just the resolver, typed to return IDs. An event from a machine has no payload, checked at definition. This closes the "typed links" gap (7 of 10 scenarios, and v5's decision 9) by deleting what needed typing. (Building on Fable 6.) Rejected: Muse's payload validators in the rules, and Astra's typed contracts, which both add surface to type something two links in ten scenarios used.
18. **`inspect`'s payload Proxy.** Deterministic now: an event whose payload has required fields, without a supplied event, is `needs_input` with `to: null`; otherwise its guards run on the real event. (Astra 3.4 and doubt c, Muse doubt c.) Rejected: Fable's extra Proxy traps, which patch the known holes of a mechanism nobody can reason about from the diagram. The cost Fable named is real: a page greys out EDIT for credits by supplying its draft prompt.
19. **`labels` and the state `label`.** Refusals use the names: "EDIT isn't possible while building. It's possible from ready." The page owns words. (Fable 3.8, Muse 9.)
20. **`expectedState` and `stale`.** The rules already refuse an event its state doesn't take. (Fable 3.9, Muse.)
21. **Exports.** `machineTables`, `defineMachine`, `defineMachines`, `deliveryArgs`, and the types `AppCtx`, `InternalCtx`, `Machine`, `Machines`, `Manifest`, `SendResult`, `CreateResult` and `Inspection`. `implementation` is gone from the machine, and manifests are frozen snapshots that the runtime itself runs. (All three.)

**One mechanism change**

22. **`ignore` links isolate the receiver in a sub-transaction.** The sender's step calls `ctx.runMutation` on the catalog's delivery mutation, the same one timers use, so the app still wires one internal mutation (`deliver`, which replaces `fire`). Whatever the receiver does, its writes are undone, the reason is recorded as `ignored`, and the sender's step stands. That includes running out of link depth or budget below it: a runaway cycle of `ignore` links stops at the limit, recorded, rather than failing the step. `rollback` links stay inline. So the timer-chain walk is gone, and the only timer rule is local: a timer's transitions send with `ignore`. (The brief's call, building on Fable 3.7 and Astra 3.6.) Rejected: deleting `rollback`, as four of the ten scenarios use it for real both-or-neither agreements.
    - *convex-test supports it* (0.0.61): a nested `ctx.runMutation` from a mutation, or from `t.run`, is a sub-transaction that sees its caller's pending writes, gets its identity, and rolls back alone, scheduled jobs included. On the local backend too: a nested mutation that threw lost its write while its caller carried on, one that returned saw its caller's pending write, and a `ConvexError` kept its data across the boundary (a plain `Error` arrives as "Uncaught Error: ..." with a stack, so history keeps its first line).
    - *Nesting:* the nested call keeps the caller's identity, so a receiver's guard reading `ctx.auth` sees what it did inline. Convex caps nested calls at 8 below the top function (on the local backend 8 ran and 9 failed with "Cross component call depth limit exceeded"), and a mutation an action runs is a new top. `LINK_DEPTH` is 8, so the two meet. A step that is itself called through `runMutation` from another mutation reaches Convex's cap a level sooner, and that failure is caught and recorded like any other an `ignore` link's receiver has.
    - *Measured* on a local backend: an empty nested mutation costs about 0.5 ms (0.44 to 0.52 ms each, over 100 in one mutation); one whole ignored delivery, the receiver's row load, role check and refusal included, 1.0 to 1.5 ms. So isolating the receiver costs about 0.5 ms a delivery over v5's inline call.

**From the coordinator, after scenario A's port**

23. **`created` is back on a done result,** as the rows the step's effect created, by table: `created: { versions: [id] }`. Typed by machine wasn't easy (the rules name a machine by a string, and nothing maps a name to its table in the types); by table it is, `GenericId<"versions">[]`, as only machines' tables have rows a step creates. `sent` stays deleted. A link's receiver's creates aren't in it: they're its own step's.

**Kept as they were:** the brand, `purge`, the write guard, `creates`, `at` and `after` timers with the periodic stay-put, history kinds with `history: false` and `pruneHistory`, `overdueTimers` and `rearmTimer`, the rules/code split, `linkedDiagram` as a labelled overview, the optional-field lint rule (an error, with a required reason on any disable), and `_creationTime` order for history. On that order: every user insert takes `self.tx.next_creation_time.increment()` (`crates/database/src/transaction/user_facing.rs`), and `CreationTime::increment` steps to the next representable float (`crates/common/src/document.rs`), so within a transaction it strictly increases by construction (Fable found both). It isn't documented, so those two files are what to re-check after a backend upgrade. On the local backend a step's row and its `ignored` row came out `...749.486` and `...749.4863`. Rejected: a per-subject `seq` (Muse) or per-transaction counter (Astra), a second sort key and a composite index for a property the backend already has.

**The diagram.** Self-loops are stays. A role's or the server's event shows its payload's fields: `EDIT(prompt) (owner)`. A creates edge says `creates 1+ version by BUILD`, as scenario A's approval creates one per approver. The legend says what `after` means (from entering the state, and again from each firing while it stays), what `--> [*]` means (final: nothing more happens, and purge may delete the row), and what `ignore` and `rollback` do.

## Patterns

No library code, just how to write these.

- **A field every state shares, that only the machine may change** (a subscription's `plan`). Put it in every member of the union, with a shared validator spread: `const billing = { plan: v.string() }`, then `v.object({ kind: v.literal("active"), ...billing })`. It's then state: the write guard protects it, an index takes `state.plan`, and only an event changes it. A plain required field on the row (v5's README implied otherwise) is app data any guarded mutation can patch.
- **Children at birth.** A start can't create, as its row doesn't exist yet. Create the parent, then send it an init event in the same mutation whose transition `creates` the children, and throw if it's refused so the parent doesn't commit half made. Or let the creator's own effect create both. The step's `created` gives back the children's IDs.
- **One event from several senders.** For people, a composite role whose check ORs: `callers: { staff: "..." }` with `staff: isOwner || isAdmin`. One event, one edge; history says `staff`. For machines, two event names and a shared transition constant spread into each state: `const discard = { to: "discarded", effect: "discard" } as const`, then `on: { DISCARD: discard, POST_ARCHIVED: discard }`.
- **Webhook dedupe.** Let's Build It's `report`: look up `(versionId, reportId)` by index, return `duplicate` if seen, send, and record the ID only when the step is done, so a refused report's retry runs again. Prune the table with its versions, or on a schedule.
- **Suspend and restore** (KYC). Keep the state to go back to in the suspended state's data, `suspended: { returnTo, ...carried data }`, and give the restoring event a guarded list, one guard per state it can return to. Every edge is on the diagram.
- **The page's words.** The diagram, history and refusals use event and state names. A page maps `kind` and event names to its own words, per transition if it needs to (scenario A wanted "Hold a place" and "Join the waitlist" for one REQUEST).

## Not supported

| | What to do instead |
| --- | --- |
| Parallel regions | Two machines on one row, each on its own `<name>State` field (the fixture lamp's `powerState` and `colorState`), born by the same events from the same senders |
| History states | The state to go back to in the data, with a guarded list (Patterns) |
| Entry and exit effects | Do the work in the effect of each transition in or out. Timers are armed on entry and cancelled on exit |
| `always` (eventless) transitions | A guarded list on the event that leads there |
| Compound states, and shared transitions | A constant spread into each state's `on`, with `as const` |
| Re-entering a state to restart its timers | An `at` timer, whose field the step moves |
| A link with a payload | The receiver reads the sender's row by `from.id`, so the data lives in the sender's state |
| Typed link targets by receiver | `targets` returns IDs (typed), and `LINK_TARGET` refuses another table's at runtime |
| Sending or creating from a start | The row's first step after it's born, or the creator's effect (Patterns) |
| A periodic `at` timer | Move its field in the step that handles it, or use `after` |
| Catching a machine's error after its step wrote, and carrying on | The builders throw it again when the handler returns. Check what you can first, and return a rejection |
| An effect calling `ctx.runMutation` | Not on its ctx. Use `sends`, which the library delivers |
| Knowing who references a row before `purge` | `purge` checks final states, not inbound references: `force` is the operator's call |
| Invoking a service | A step is one mutation. Its effect schedules an action, the state says the call is out, and the action reports back through an internalMutation (`projects.report`) |

## Changes from v5

- The raw db and the runtime are behind module-private `WeakMap`s; `implementation` is gone from the machine.
- Callbacks get frozen, `Readonly` inputs. Effects have no `runMutation` or `runQuery`.
- The rethrow applies once a step has written, and to failed creates.
- `ignore` links run in a sub-transaction through `deliver` (which replaces `fire`, with `deliveryArgs` for `timerArgs`); the timer-chain walk is gone.
- Links are resolvers returning IDs, with no payloads. A link reads the row fresh.
- Re-entry, `labels`, state `label`, `expectedState`, `stale` and inspect's Proxy are gone. `on: {}` and a payload on a machine's event are refused.
- `after` must be finite and above 0, and an `at` time finite.
- `inspect` is `null` without a role, `needs_input` by the payload's validator, and shows timers without jobs. Every method needs a catalog.
- Refusal codes are upper case; errors carry no state data or other rows' IDs.
- `created` is back on `send`'s done result, by table; `results` validators for `returns`.
- `overdueTimers` is a mutation, and it and the other operator functions need the brand.
- Let's Build It: the account by identity, dedupe by version and report, `returns` everywhere, a literal `model`, no `versionSteps`.
- Lint: arrays, unions, `v.any()` and records on a machine's table; writes the rule can't read are reported.

## The library's size

`convex/lib/machine.ts` is 1,196 lines (v5 1,246, v4 1,031), and `lib/mermaid.ts` is 83 (v5 86, v4 95). Formatted the same way, by prettier at 150 columns, they're 1,393 and 88 (v5 1,418 and 90, v4 1,148 and 99). So v6 is 50 lines under v5 counted as written and 25 under through prettier, and still 165 over v4 (245 through prettier). The deletions (re-entry, labels, `expectedState`, the Proxy, link payloads, the timer-chain walk) saved more than the fixes cost (frozen inputs, the write flag and failed creates, the operator brand, catalog gating, the finite and `on: {}` checks); the sub-transaction delivery, `results` and `created` took some of it back. The gap to v4 is what v4 didn't have: the brand, `purge`, the operator's three functions, periodic and refused timers, history kinds and pruning, the rethrow, and now the sub-transaction.

Around it: the app's machine files (`project.ts`, `version.ts`) are 244 lines (v5 249, v4 229), the rest of the app 337 (v5 304: `returns` validators, `accountOf`, the corrected dedupe), the lint rules 809 (792) with 715 lines of tests (671), and the library and app tests 2,753 (2,363), most of the growth being round 3's reproductions and the fixtures that make them.

## Layout

```
convex/
  states.ts             the two unions: projectState, versionState
  schema.ts             the library's tables, then accounts, projects, versions and reports
  lib/machine.ts        the library: machineTables, defineMachine, defineMachines and the write guard
  lib/mermaid.ts        stateDiagram and linkedDiagram, from manifests
  machines.ts           the catalog, the delivery mutation, and the operator's overdueTimers, rearmTimer and pruneHistory
  functions.ts          the app's guarded mutation and internalMutation
  project.ts, version.ts  the two machines: their rules, then the code behind them
  projects.ts           endpoints: createProject, send, report, nextSteps, addCredits, get, history
  seed.ts               seed and reset
  fixtures/             test-only tables and machines (lamps, jobs, polls, rooms, guests, pings, kits, parts, testers), bad writes and a failing db, not deployed
  letsBuildIt.test.ts   34 tests: the lifecycle, the watchdog, LBI's bugs, roles, reads, endpoints, the reproductions
  machine.test.ts       51 tests: births, timers, effects, creates, roles, links and their limits, purge, the operator, the checks, diagrams
  writeGuard.test.ts    7 tests: the runtime write guard, the raw db, the internal boundary, and both halves of the rethrow
  types.check.ts        compile-time probes: each @ts-expect-error must be an error, and each was read to fail for its reason
eslint-rules/           the lint rules (see its README)
scripts/diagrams.ts     writes docs/diagrams.md from the catalog (--check to verify)
docs/diagrams.md        the generated Mermaid; docs/diagrams/ has the same as PNGs
docs/reviews/           round 1 (of v3), round 2 (of v4) and round 3 (of v5)
scenarios-a/, -b/       ten scenarios, ported to earlier versions and being re-ported. The root's checks and lint skip them
```
