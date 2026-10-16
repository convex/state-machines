# Convex-native state machines, v7

Each machine's states are a Convex union in the app's schema, one member per state, tagged with `kind`, on a field named `state` (or `<name>State` when a row holds more than one machine). Nothing else about the machine is on the app's row. Its timers and history are two library tables the app spreads into its schema. The machine's rules are data, frozen into a manifest at load: the diagrams draw the manifest, and the runtime runs it.

v7 is v6 with round 4 applied: three reviews of v6 (Fable, Astra/Codex and Muse, in `docs/reviews/round-4/`), which for the first time agreed on one blocker, and a short list of small fixes with reproductions. It's a short, converging pass: one rule changed (`ignore` isolates refusals only), the brand closed, every fix with its reproduction as a test, and nothing redesigned that the reviews didn't name. Round 5 (`docs/reviews/round-5/`), the last, confirmed round 4's fixes and found two more blockers, which v7 now fixes too, with a lint rule and a cron (Changes from v6).

```bash
npm install
npm run check        # tsc on convex/, scripts/ and eslint-rules/; 107 tests; the lint rules and their 138 tests; the diagrams up to date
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

- **The union.** Each member has only its own state's data. `defineMachine` reads the states off the schema (the types from the data model, the runtime from the validators), and every state needs rules: `{}` is a final state, and `on: {}` or an empty list (`GO: []`) is refused. `state.kind` takes an ordinary index. A stored state is checked against its member, data and all, before a guard sees it. `model` is a union of literals made from one const, `MODELS`, so the list, its order and the type are one thing.
- **A row is born by an event.** `create(ctx, fields, event)` runs the `start` entry's transition: its role check, its guards, and an effect that returns the first state with its data. A start neither sends nor creates, so every machine on a row is born before any step can touch it. Machines sharing a row take the same start events from the same senders, which the catalog checks, and the diagrams mark those births `born with <machine>`.
- **Events by who sends them.** A role (`owner`), `server`, another machine, or a timer. A role is declared with the sentence a refused caller gets, and its check (in the second argument) gets `{ id, row }`. `send` always runs it before any guard, from internal code too. A machine's events arrive only by its links, and carry no payload: the receiver reads the sender's row by `from.id`. A timer's events come only from its timer.
- **The internal brand.** `server` events, server start events, `purge` and the library's own functions (`deliver`, `rearmTimer`, `overdueTimers`, `pruneHistory`) need the ctx of a function built with the app's `internalMutation`, which brands it with a symbol only the library holds. The catalog makes that builder from Convex's raw one, and nothing in the library hands out what adds the brand, so public code can't reach them by mistake: a type error at the call (the operator's functions included), and `INTERNAL_ONLY` at runtime. It stops mistakes, not the app's own code. As with any internal function in Convex, a server function can run `ctx.runMutation(internal.machines.deliver, ...)` itself, which forges a link's event or fires a timer early, or call a registered function's undocumented `_handler`, which runs its builder, brand and all, on whatever ctx it's given; both are deliberate, and unguarded at runtime. The `no-brand-bypass` lint rule refuses both: the delivery outside `convex/machines.ts`, and `_handler` outside the tests, which use it to get the brand (`convex/test.setup.ts`). And a delivered link's depth and budget are held to the limits as they arrive, so not even a forged one can lift them.
- **Guards, with their "why not".** Named in the rules with the sentence a refused caller gets, given `{ db, auth }`: a reader and who's asking. A list is tried in order; only its last item may be unguarded, and the diagram numbers them: `[1. retriesLeft]`, `[else]`.
- **Effects return the whole next state, from inputs they can't change.** `{ kind: "ready", model, builtAt }`, typed as the member its transition enters, checked at runtime (`WRONG_STATE`), and another state's fields are a type error. The row, state and event an effect gets are frozen copies, typed `Readonly`, so `state.n++` is a type error and throws. The step compares its result with a copy no callback gets, as freezing can't stop a write into an `ArrayBuffer`. The state an effect returns is checked, then frozen once: that one object is what's saved, compared, given to links and recorded. Effects get the guarded db, so they write app data (the refund), never a machine's state, and no `runMutation` or `runQuery`: a nested function would run outside the step.
- **Links are declared, and the library sends them.** `sends` names the machine, the event and what a refusal does. `links` has the code that finds the rows: IDs (typed), a list, or `[]`, read on the row as it is when that link runs. They run after the step is saved, and the receiver's code gets `from: { machine, id }`. `"ignore"` means a refusal over there doesn't undo my step: the receiver steps in its own sub-transaction (`ctx.runMutation` on the catalog's delivery mutation), and if it refuses, or a rollback link below it is refused, its writes are undone, the sender's step stands, and the sender's history records why as `ignored`. Anything else the receiver throws (a bug, its own link limits, Convex's nesting cap) fails the sender's step, as it would inline, so whoever sent that retries it once it's fixed. `"rollback"` steps the receiver inline: a refusal throws `LINK_REFUSED`, so both steps happen or neither does. Either way, the sender's own link code throwing, a row that isn't an ID of the receiver's table (`LINK_TARGET`) and its link limits fail its step. Links stop at 4 deep and 100 per step, counted across the sub-transactions, and past either the step fails. A timer's transitions send with `ignore`: under `rollback`, a refusal would fail the timer's step on every rearm. A step's result says where the row is once its links have run: a link back to it may have moved it on.
- **Creating rows from a step.** A transition declares `creates: { machine: "version", event: "BUILD" }`, and its effect calls the `create` it's given, once or more, which runs the child's start and returns its ID. Creating anything else, or not creating what's declared, is `UNDECLARED_CREATE`. A create that fails fails its step as the effect ends, caught or not, before anything is saved or sent, and if one of its failures is a bug, that's the step's failure, never a refusal before or after it. The step's result lists what it created, by table: `{ status: "done", from, to, created: { versions: [id] } }`.
- **Timers** are events the clock sends, `after` a finite delay above 0 or `at` a required number field in the state's data, kept as a row in `machineTimers`. Leaving a state cancels its timers. Staying keeps them, and the fired timer's own step, when its transition stays, arms it again from now, so a timer whose transition stays is periodic. An `at` timer moves when its field does, and a fired one whose field didn't move is spent. A timer its state refuses is spent, and recorded. One delivery: if its step throws (a bug in an `ignore` link's receiver included), it all rolls back, the timer stays and its job shows as failed in `overdueTimers`, until `rearmTimer`. Let's Build It's cron (`convex/crons.ts`) runs `machines:failedTimers` every five minutes, which throws while any timer's job has failed, so it shows in the logs without an operator asking.
- **History** is a row in `machineHistory` per fact, in `_creationTime` order, with a `kind`: `step`, `refused` (a timer), `ignored` (an `ignore` link's receiver refused, and why) or `purged`. `history: false` on a machine drops the `step` rows; the other three are always written. `pruneHistory` deletes old rows, 500 at a time.
- **Deleting.** A business deletion is a transition into a final state (the project's DELETE). `purge(ctx, id)` is for operators and internal code: it deletes a row whose machines are all in final states (or any, with `{ force: true }`), every timer on it, and records it. `ctx.db.delete` on a machine's table is refused.
- **The catalog.** `defineMachines(schema, [project, version], { mutation, internalMutation, deliver })` checks the machines together at load, every problem at once: every state field has one machine, every link and create lines up, siblings start alike. Until a machine is in a catalog, all its methods throw, and the error names both causes: add it to `defineMachines`, or import `convex/machines` (or `convex/functions`) in the file that uses it, so the catalog loads. A query-only module needs that import too. Its `results` validators are built the first time they're read, which takes the catalog for a machine that creates rows.
- **The builders.** The catalog takes Convex's raw `mutation` and `internalMutation` and returns the app's, which `convex/functions.ts` re-exports. They get a db that can't write a machine's state, insert, replace or delete its rows, or touch the library's tables: a compile error that says why, `STATE_WRITE_OUTSIDE_MACHINE` at runtime, and the lint rules for casts. The raw db underneath is in a module-private `WeakMap`, out of app code's reach. And a machine call that throws once its step has begun writing (a timer's step begins with deleting its timer) fails the mutation even if the handler catches it; one that throws before (`NOT_FOUND`, `CONCURRENT_SEND`) is an ordinary error.
- **Duplicates stop at the boundary.** A client's mutation runs once. A provider that retries sends its own event ID, and the endpoint keeps the ones that took effect, as `projects.report` does. A report whose step failed (a bug in the project's step, under `ignore` too) isn't kept, so its retry runs once the bug is fixed.
- **`inspect`** runs the same `decide` as `send`, without writing, for each event the caller's roles may send, and returns `null` if none passes. An event whose payload has required fields is `needs_input` (with no `to`) until the page supplies one to try. It reads the timer rows, not their jobs, so a page doesn't re-run on every job transition. It predicts the role check and the transition; it can't foresee an effect, a create or a rollback link failing.

## The API

```ts
// convex/schema.ts: the library's two tables, beside the app's
export default defineSchema({ ...machineTables, projects: defineTable({ ...fields, state: projectState }) });
// convex/project.ts: a machine on a table of that schema. The rules are data; the second argument is the code.
export const project = defineMachine(schema, rules, { callers, guards, effects, links });
// convex/machines.ts: every machine, checked together; the app's builders, made from Convex's raw ones; the library's internal functions
export const machines: Machines<typeof schema> = defineMachines(schema, [project, version], { mutation, internalMutation, deliver: internal.machines.deliver });
export const deliver = machines.internalMutation({ args: deliveryArgs, handler: machines.deliver }); // timers, and `ignore` links
// convex/functions.ts: what app code imports. Their db can't write a machine's state; the internal one's ctx has the brand.
export const { mutation, internalMutation } = machines;

// rules:      { name, table, field?, history?: false, callers?: { [role]: whyNot }, guards?: { [name]: whyNot },
//               events: { [role | "server" | machine]: { [EVENT]: payload } }, states: { start: { on }, [kind]: { timers?, on? } } }
// a timer:    { [EVENT]: { after: ms } | { at: "requiredNumberField" } }
// on:         { [EVENT]: transition | transition[] }, a list tried in order, never empty
// transition: { to?, guard?, effect?, sends?: [{ machine, event, onRefused: "rollback" | "ignore" }], creates?: { machine, event } }
// code:       callers: { [role]: (ctx, { id, row }) => boolean },  guards: { [name]: (ctx, { id, row, state, event, from }) => boolean },
//             effects: { [name]: async (ctx, { id, row, state, event, from, to, create }) => nextState },
//             links: { "machine.EVENT": ({ db, id, row, state, next, event }) => id | id[] }

await project.create(ctx, fields, event)    // done { id, from: "start", to } or rejected { code, reasons }
await project.send(ctx, id, event)          // done { from, to, created } or rejected { code, reasons }. `to`: the row's state once its links ran
await project.inspect(ctx, id, eventsToTry?) // { kind, events this caller may send, timers }, or null
await project.purge(ctx, id, { force? })    // internal ctx only: a row in a final state, its timers, recorded
project.events.owner, project.startEvents.owner // validators for an endpoint's args
project.results.send                        // validators for its `returns`: create, send and inspect, built from the catalog
machines.overdueTimers(ctx), machines.rearmTimer(ctx, { machine, id, event }), machines.pruneHistory(ctx, { before }) // internal ctx only
// Thrown: ConvexError({ code, message }), a fixed sentence. Refusals: NOT_ALLOWED, NOT_ACCEPTED, GUARD_BLOCKED. A wiring mistake is a plain Error at load.
```

## The decisions, and what was rejected

Numbered as in the brief for v7. Reviewers' numbers are from their round-4 reviews.

**The one design change** (all three reviewers, and both scenario ports)

1. **`ignore` isolates refusals only.** The receiver still steps in a sub-transaction, but its step is caught and recorded as `ignored` only when it's a refusal: a `rejected` result, or a refused `rollback` link further down, which arrives as a `ConvexError` with code `LINK_REFUSED`. The code is read from the error's data, never its message. Everything else rethrows and fails the sender's step as it would anywhere: a receiver's bug, `LINK_DEPTH`, `LINK_BUDGET`, and Convex's own nesting error. `hop` (the budget and depth charge) moved above the `try`, so the sender's own limits fail its step too, as its resolver and `LINK_TARGET` already did. So a bug in the project's step fails the pipeline's report, which isn't kept, and its retry runs once it's fixed; and a timer whose receiver throws shows in `overdueTimers` as failed until `rearmTimer`. The sub-transaction stays because a refused rollback link below the receiver arrives after the receiver wrote, and only a sub-transaction undoes that alone. (Fable 3.1, 3.2 and 5a; Astra P1; Muse 5a.) Rejected: Muse's call to keep isolating `LINK_DEPTH` and `LINK_BUDGET` as limits rather than bugs: either one hit below is a runaway or a fan-out that outgrew its step, which someone has to see, and a timer that hits one shows as failed, where an operator looks.
2. **The budget comes back from every isolated delivery.** A refused branch's sub-transaction throws, so its return value is lost. The delivery mutation puts the budget its run has left into the `LINK_REFUSED` error's data as it leaves, and the sender sets its budget from that when it catches it; a refusal or a success returns it as before. A receiver's effect that catches a refused create still fails its step as the effect ends, so that refusal leaves through the delivery too, with the budget. Two ignored branches that each spend 60 rollback links and are then refused now fail at the 100-link budget with `LINK_BUDGET`, after 99 effects; v6 ran 122 and the step was done. (Astra P2, Muse C1.) Rejected: Fable's fresh budget for each `ignore` receiver, with depth alone bounding the chain. A tree four deep could then run 100 to the fourth links, and Convex's transaction limits would stop it with their error instead of the library's.
3. **`LINK_DEPTH` is 4,** so the library's error fires before Convex's nesting cap of 8, even when a step is entered through `runMutation`. No real chain in the example or the ten scenarios is deeper than 3. (Fable 5c; Muse C3 asked for the recursive test.) On the local backend (`precompiled-2026-10-06-a3538c6`, convex 1.46.0):
    - Convex's cap is as v6 found it: 8 nested `runMutation` calls ran, and the 9th failed with "Cross component call depth limit exceeded".
    - A four-deep `ignore` chain (each hop in its own sub-transaction, a level deeper) ran to its end when its first step was entered directly, through one `runMutation`, and through four, where its last hop was Convex's 8th nested call. A fifth hop failed the whole step with `LINK_DEPTH` each time, and nothing committed.
    - Entered five deep, the chain hit Convex's cap first, and that failed the step too, where v6 would have recorded it as `ignored`.
    - A receiver's refused rollback link crossed the real sub-transaction boundary as a `ConvexError`, its code and the budget intact: the sender recorded it as `ignored` and its step stood, and the branch's writes were undone. Two such branches of 60 links each failed the step with `LINK_BUDGET`, and nothing committed.
    - convex-test doesn't enforce Convex's nesting cap, so these checks are what the tests can't stand in for. Each ignored delivery still costs a function execution: v6 measured about 0.5 ms for an empty nested mutation and 1.0 to 1.5 ms for a whole ignored delivery.

**Fixes, each with a regression test from its review's reproduction**

4. **The brand is closed.** Any public mutation could borrow it: `{ ...ctx, ...machines.internal.input(ctx).ctx }`. `defineMachines` now takes Convex's raw `mutation` and `internalMutation` and returns the finished builders, so nothing hands out the customization that adds the brand, and `functions.ts` is two re-exports. Tests get it through the internal builder's handler, as Convex runs it (`throughInternal` and `asInternal` in `test.setup.ts`). (Fable, blocking.) It doesn't close Fable's forged link (3.3), as this said before round 5: any server function can still run the delivery itself, as it can any internal function in Convex. The brand stops mistakes, and the lint rule the deliberate holes (the internal brand, above). Cost: about 6 lines, and convex-helpers' `customMutation` is now the library's import rather than the app's. The cheap version, a lint rule refusing `machines.internal` outside two files, wasn't needed: nothing tangled.
5. **A timer's deletion is its step's first write,** marked before its guards run, so internal code that catches a guard's error can't commit the deletion alone, which left the timer gone and its row never told. (Astra B.)
6. **Binary state can't lose an update.** The step compares with a copy of the state no callback gets; freezing can't protect an `ArrayBuffer`'s bytes, so an effect that wrote into one and returned its input was saved as unchanged. (Astra A.)
7. **Validation errors are fixed sentences.** The validator's own message quotes the value (``got `"PRIVATE_VALUE"` ``), which for a stored state is its data. Now `UNKNOWN_STATE` says "A jobs row's state isn't a valid running.", through `send` and `inspect` alike, and `INVALID_EVENT` and `WRONG_STATE` say which event or effect. (Astra C.)
8. **`next` is frozen once,** right after the effect's result is validated, and that one object is what's saved, compared, given to links and recorded. A link that changed it changed the `ignored` row and the result. (Fable 4, Muse C2.)
9. **The operator functions are typed `& InternalCtx`,** like `purge`, with type probes for each, and the delivery reference must be an internal mutation. (All three.)
10. **An empty transition list is a definition error,** starts included: `GO: []` took the event and did nothing, so a state with only those was a dead end that wasn't final. A type error too. (Astra 4.)
11. **`onRefused` is required in the type,** not just the check: a link without it is "Property 'onRefused' is missing", on the link. (Fable 2.)
12. **The result's `to` is the row's state after its links,** read again only when the step sent any. An `ignore` cycle's NUDGE now says `stopped`, where its last hop left it. (Fable 2, Muse 3.2.)
13. **`results.*` are this machine's.** `created` lists only the tables its transitions create, and inspect's `event` is a union of its callers' event names; a machine with no roles inspects to `null`, so that's its validator, and a machine whose roles send only start events inspects to an object with no events (round 5: this was keyed on the events, and refused its own result). The catalog knows which table a created machine is on, so the validators are built the first time they're read. Their types are as they were: nothing in the types maps a machine's name to its table, so `created`'s type still lists every machine's table, and the validator is the tighter of the two. (Muse A2.)
14. **Let's Build It's `addCredits` refuses a non-finite amount or balance,** so `Infinity`, or a top-up past `Number.MAX_VALUE`, can't make credits no build spends down. (Astra 3.)

**The diagram and the docs**

15. **The legend says what runs.** `ignore` means a refusal over there doesn't undo my step; my own link code failing, or the receiver's bug, fails my step. A `sends` arrow reaches none to many rows. Links go 4 deep and 100 per step. A timer its state refuses is spent, a fired `at` timer whose field didn't move is spent, and a timer whose step throws stays pending with a failed job until `rearmTimer`. An `after` timer counts again from its own firing when that transition stays, not from any step that stays (Fable's correction). Machines on one row are drawn `born with` each other, optional state data with `?`, and the one-to-one claim is scoped, once, to the declared transitions. (Fable 6, Astra 6, Muse 6.)
16. **History order across sub-transactions, and wide fan-outs.** Both are below: the order under "Kept", and the fan-out in Patterns. (Fable 3.5 and 3.7.)

**Rejected**

- **Deleting the timer rule** ("a timer's transitions send with `ignore`", Astra 5). With refusal-only isolation, a timer's refused `rollback` link would fail its step on every rearm: a wedge by design. The rule stays, and its message says why.
- **Deleting `startEvents`, `linkedDiagram`, or two machines on one row** (Fable 4). The scenarios use all three.
- **Deleting the `Validate` type mirror** (Muse X1). Muse argued it's worth its lines for agents: an error on the offending property, with a sentence as its reason. Drift between it and `check` degrades to a load-time throw.
- **Renaming `events` on the machine,** which shares a name with the rules' `events` (Fable 2), and Convex's `transactionLimits` on the nested call (Fable 8): not asked for, and neither changes what runs.

**Kept as they were:** the state union with `kind` on `state` or `<name>State`, nothing but the state on the app's row, the library's bookkeeping in `...machineTables`, history optional per machine, the optional-field lint rule (an error, with a required reason on any disable), `purge`, the write guard, `creates`, `at` and `after` timers with the periodic stay-put, `overdueTimers` and `rearmTimer`, the rules/code split, `linkedDiagram` as a labelled overview, and `_creationTime` order for history. On that order: every user insert takes `self.tx.next_creation_time.increment()` (`crates/database/src/transaction/user_facing.rs`), and `CreationTime::increment` steps to the next representable float (`crates/common/src/document.rs`), so within a transaction it strictly increases by construction (Fable found both). Across the sub-transaction boundary it held too, on the local backend: a fan-out's step row, four receivers' step rows written in four sub-transactions, and the sender's `ignored` row after them came out `...726.371`, `.3713`, `.3716`, `.3718`, `.372` and `.3723`; a four-deep `ignore` chain's rows, each a level deeper, `...209.113` to `.114`; and in Let's Build It, a version's SUCCEEDED and its project's BUILD_SUCCEEDED from the sub-transaction `...882.501` and `.5012`. A sub-transaction continues its parent's counter. None of this is documented, so those two files, and this order across `runMutation`, are what to re-check after a backend upgrade. Rejected: a per-subject `seq` (Muse, round 3) or per-transaction counter (Astra, round 3), a second sort key and a composite index for a property the backend already has.

**The diagram.** Self-loops are stays. A role's or the server's event shows its payload's fields: `EDIT(prompt) (owner)`. A creates edge says `creates 1+ version by BUILD`, as scenario A's approval creates one per approver. A birth on a shared row says `born with color`. The legend says what `after` means, what `--> [*]` means (final: nothing more happens, and purge may delete the row), what `ignore` and `rollback` do, the limits, and when a timer is spent or waits for `rearmTimer`.

## Patterns

No library code, just how to write these.

- **A field every state shares, that only the machine may change** (a subscription's `plan`). Put it in every member of the union, with a shared validator spread: `const billing = { plan: v.string() }`, then `v.object({ kind: v.literal("active"), ...billing })`. It's then state: the write guard protects it, an index takes `state.plan`, and only an event changes it. A plain required field on the row is app data any guarded mutation can patch.
- **Children at birth.** A start can't create, as its row doesn't exist yet. Create the parent, then send it an init event in the same mutation whose transition `creates` the children, and throw if it's refused so the parent doesn't commit half made. Or let the creator's own effect create both. The step's `created` gives back the children's IDs.
- **One event from several senders.** For people, a composite role whose check ORs: `callers: { staff: "..." }` with `staff: isOwner || isAdmin`. One event, one edge; history says `staff`. For machines, two event names and a shared transition constant spread into each state: `const discard = { to: "discarded", effect: "discard" } as const`, then `on: { DISCARD: discard, POST_ARCHIVED: discard }`.
- **A wide fan-out.** Each `ignore` delivery is its own function execution, a sub-transaction with its own argument and return validation, and one step sends 100 links at most. To tell more than a few dozen rows, don't link them all: give the receivers a `server` event for it (two event names, a shared transition, as above), and have the effect schedule an internal mutation that sends it to one page of rows and schedules the next. Each page is then its own transaction, and a receiver's bug fails that page, not the sender's step.
- **Webhook dedupe.** Let's Build It's `report`: look up `(versionId, reportId)` by index, return `duplicate` if seen, send, and record the ID only when the step is done, so a refused or failed report's retry runs again. Prune the table with its versions, or on a schedule.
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
| An `ignore` link that swallows the receiver's error | Only a refusal is ignored. Have the receiver refuse, with a guard, what it can't take; anything it throws fails the sender's step, to be retried once it's fixed |
| Catching a machine's error after its step wrote, and carrying on | The builders throw it again when the handler returns. Check what you can first, and return a rejection |
| An effect calling `ctx.runMutation` | Not on its ctx. Use `sends`, which the library delivers |
| Knowing who references a row before `purge` | `purge` checks final states, not inbound references: `force` is the operator's call |
| Invoking a service | A step is one mutation. Its effect schedules an action, the state says the call is out, and the action reports back through an internalMutation (`projects.report`) |

## Changes from v6

- `ignore` isolates refusals only: a receiver's bug, its link limits and Convex's errors fail the sender's step, and so do the sender's own limits. A refused branch gives back the budget it spent. `LINK_DEPTH` is 4.
- `defineMachines` takes Convex's raw `mutation` and `internalMutation` and returns the app's; `machines.guard` and `machines.internal` are gone, and `functions.ts` re-exports. Tests get the brand through the internal builder (`asInternal`, `throughInternal`).
- `deliver`, `rearmTimer`, `overdueTimers` and `pruneHistory` are typed for the internal ctx, and the delivery reference must be internal.
- A timer's deletion is its step's first write. Binary state is compared with a copy no callback gets. `next` is frozen once. A step's `to` is where its links left the row.
- Validation errors are fixed sentences, with no value in them.
- `onRefused` is required in the type, and an empty transition list is refused.
- `results` are built from the catalog: `created` has the tables the machine creates, inspect's events are its callers', and a machine without roles inspects to `null`.
- Diagrams: `?` on optional state data, `born with` on a shared row's births, and a legend for `ignore`, the limits and timers. `stateDiagram(manifest, manifests)` takes the catalog's to mark births.
- Let's Build It: `addCredits` refuses a non-finite amount or balance.

Round 5, the last pass (`docs/reviews/round-5/`), with each blocker's reproduction as a test:

- A create that failed fails its step as the effect ends, caught or not, before anything is saved or sent. Of its failures, a bug is kept over a refusal, and the delivery never passes a remembered bug off as a refusal, so a later refused link can't hide it (Astra P1). The check after a delivered step that this replaces is gone.
- `results.inspect` is an object whenever the machine has roles, its events empty if they're all start events (Astra P2, Muse).
- The README says what the brand stops: mistakes, not the app's own code. The new lint rule `no-brand-bypass` refuses the delivery outside `convex/machines.ts`, and `_handler` outside tests (Fable, Muse).
- A delivered link's depth and budget are held to 0 to 4 and 0 to 100 as they arrive, NaN or below 0 as 0 (Fable).
- The catalog's error says to add the machine to `defineMachines`, or to import `convex/machines` in the file that uses it (Fable, Muse, Astra).
- Let's Build It: a cron throws while a timer's delivery has failed (`machines:failedTimers`, `convex/crons.ts`) (Fable).

## The library's size

`convex/lib/machine.ts` is 1,250 lines (v6 1,196, v5 1,246, v4 1,031), and `lib/mermaid.ts` is 87 (v6 83). Formatted the same way, by prettier at 150 columns, they're 1,446 and 93 (v6 1,393 and 89). So v7 is 54 lines over v6 as written, 53 through prettier, and 4 over v5 as written. Round 5 took 17 of them (1,233 before it, 1,429 through prettier): about 5 for a failed create ending its step as the effect ends (less the check it replaced), 4 for keeping a bug over a refusal, 3 for the clamp, 2 for the delivery's guard, and a line each for `refused` and the catalog error's second cause. Round 4's 37 went: `results` from the catalog about 10 (the lazy build, the creatable tables, inspect's event names, and `null` without roles); refusal-only isolation and the budget's return about 7 (the delivery's catch and the caught-create check, less v6's `messageOf`); the brand about 6 (`defineMachines`' builders and `customMutation`); and a line or two each for the rest: the result's `to`, the baseline copy, the empty list, the timer's write, and the comments that say why. `onRefused` in the type deleted the mirror's `Unset`.

Around it: the app's machine files (`project.ts`, `version.ts`) are 244 lines, as in v6; the rest of the app 356 (v6 337: `functions.ts` is re-exports, `addCredits` checks the balance, and the failed-timer check and its cron); the lint rules 882, with 772 lines of tests (v6 809 and 715: `no-brand-bypass`); and the library and app tests 3,121 (v6 2,757), the growth being rounds 4 and 5's reproductions and the fixture pieces they need (ping's `ignore` cycle, tester's bytes, guarded timer and onward link, the delivery that catches, and the kit's FILL).

## Layout

```
convex/
  states.ts             the two unions: projectState, versionState
  schema.ts             the library's tables, then accounts, projects, versions and reports
  lib/machine.ts        the library: machineTables, defineMachine, defineMachines (the catalog and the app's builders) and the write guard
  lib/mermaid.ts        stateDiagram and linkedDiagram, from manifests
  machines.ts           the catalog, made with Convex's raw builders, the delivery mutation, the operator's overdueTimers, rearmTimer and pruneHistory, and failedTimers
  crons.ts              failedTimers, every five minutes
  functions.ts          the app's guarded mutation and internalMutation, re-exported from the catalog
  project.ts, version.ts  the two machines: their rules, then the code behind them
  projects.ts           endpoints: createProject, send, report, nextSteps, addCredits, get, history
  seed.ts               seed and reset
  fixtures/             test-only tables and machines (lamps, jobs, polls, rooms, guests, pings, kits, parts, testers), bad writes and a failing db, not deployed
  test.setup.ts         convex-test on either schema, fake time, and the tests' way to the brand
  letsBuildIt.test.ts   37 tests: the lifecycle, the watchdog, LBI's bugs, roles, reads, endpoints, the reproductions
  machine.test.ts       63 tests: births, timers, effects, creates, roles, links and their limits, purge, the operator, the checks, diagrams
  writeGuard.test.ts    7 tests: the runtime write guard, the raw db, the internal boundary, and both halves of the rethrow
  types.check.ts        compile-time probes: each @ts-expect-error must be an error, and each was read to fail for its reason
eslint-rules/           the lint rules (see its README)
scripts/diagrams.ts     writes docs/diagrams.md from the catalog (--check to verify)
docs/diagrams.md        the generated Mermaid; docs/diagrams/ has the same as PNGs
docs/reviews/           round 1 (of v3), round 2 (of v4), round 3 (of v5), round 4 (of v6) and round 5 (of v7)
scenarios-a/, -b/       ten scenarios, ported to earlier versions and to be re-ported to v7. The root's checks and lint skip them
```
