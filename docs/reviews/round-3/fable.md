## 1. Verdict

Better than v4: the two wedges are closed, the privileged boundary is a brand instead of a lint rule, deletion is sane, and every round-2 reproduction is a test. I would use it now for an app shaped like Let's Build It, after narrowing the rethrow (3.1) and closing the raw-db hole (3.2), neither of which is more than ten lines. It is not as simple as it could be: three timer behaviours, three link rules plus a non-local chain check, five validation walks, two label systems and fourteen error codes, for an example whose four links all say `ignore` and never re-enter a state.

## 2. Round-2 issues not fixed, or fixed badly

- **`implementation` is read-only one level deep (Muse 10).** `convex/lib/machine.ts:967` freezes the property. Its contents are plain mutable objects, so `project.implementation.effects.useBuild = ...` still works from any module at runtime. The repo's own test does exactly this at `convex/letsBuildIt.test.ts:506` (`cancel.payload = () => ...`). The README sentence is accurate and the issue is unaddressed.
- **The catalog still activates lazily (Muse, round 2 §2).** `catalogOf` at `convex/lib/machine.ts:625` throws on the first step, not at load. Only the double-catalog half was fixed (`:1001`).
- **Five validation walks, not one (Muse 8).** `Validate` (`:328`), `check` (`:1123`), `linkProblems` (`:1190`), `timerChains` (`:1226`) and the catalog body (`:990-1015`). They share an output list, not a walk. Fable 7 is also still true: `creates` touched `Transition` `:65`, `TransitionCheck` `:295`, `CreateFn` `:225`, `buildManifest` `:1114`, `check` `:1161-1167`, `Manifest` `:438`, `linkProblems` `:1198` and `mermaid.ts:45`.
- **#635 is still over-claimed (Astra P2 7, second half).** `convex/lib/machine.ts:16-17` says a button `inspect` offers is the step `send` takes. It can't foresee a `rollback` refusal, a created child's start refusing (`:760`), or an effect throwing. Astra asked for the doc to say "authorization and transition choice, not success".
- **`inspect` answers a caller with no role (Muse 2, Astra §2).** `convex/lib/machine.ts:868` returns `kind`, `label` and the timers to anyone who holds an ID; `convex/machine.test.ts:197` shows Sam getting the job's kind with `events: []`. The app's queries check ownership, but the library's one read endpoint is the one that doesn't. Return `null` when no role passes.

## 3. New issues in v5, ranked

**Correctness**

1. **The rethrow poisons the transaction on errors thrown before anything was written.** `exclusive` at `convex/lib/machine.ts:492-494` records every error. Probed on a guarded ctx: a handler that catches `NOT_FOUND` from `project.send` on a bogus ID fails the mutation; two parallel sends where the handler catches the second's `CONCURRENT_SEND` fail the mutation even though the first send was clean. Both leave nothing half-done, so the rethrow buys nothing there. Fix: a `dirty` WeakSet set just before the first effect runs (`apply` `:946`, `birth` `:641`); `exclusive` records only if the db is dirty. Four lines. The "check first what you can" row in the README then stops being necessary.
2. **The raw db is reachable from any public mutation.** `RAW = Symbol.for(...)` at `:468` and `[RAW]: db` at `:536` is an own enumerable symbol on the guarded db. Probed from a ctx built with `machines.guard`: both `ctx.db[Symbol.for("convex-machines.rawDb")].patch(id, { state })` and `ctx.db[Object.getOwnPropertySymbols(ctx.db)[0]].patch(...)` write the state with no error. The lint rule can't see it. Fix: a module-private `WeakMap<guarded, raw>` looked up by `raw()`. Nothing discoverable, three lines.
3. **`on: {}` is a non-final state that looks final.** `final: !on && !timers.length` at `:1100`. Probed: no `--> [*]` edge, `purge` refuses it with `NOT_FINAL`, and `notAccepted` says it's "possible from" nowhere. Agents write `on: {}` for "nothing happens here". Fix: `check` refuses an empty `on`, or treats it as final.
4. **Two machines on one row must share start event names, not groups.** `:1003` compares event names. Power's `INSTALL` under `anyone` and color's under `server` pass the catalog; a public `power.create` then throws `INTERNAL_ONLY` from color's `sender` (`:922`) halfway through `birth`. Compare the group too.
5. **`creates` is charged against the link budget with the links' message.** `hop` at `:758` decrements `LINK_BUDGET`; an effect that creates 101 children gets "One step sent more than 100 links". A created row can't cascade (starts can't send or create), so exempt creates, or fix the message.

**Complexity**

6. **Three timer behaviours in one function.** `syncTimers` `:784-802`: stay keeps timers but re-arms the fired one; `to` its own state restarts every `after` timer; an `at` timer is spent unless its field moved. Five README sentences to explain, and the diagram can't tell two of them apart (7). Delete re-entry: `to: own` means stay. A restartable deadline is an `at` timer on a field, which the `job` fixture already does with `deadline`.
7. **`rollback` costs more than it's used.** All four Let's Build It links ignore; `rollback` appears only in the `ping` fixture. It costs `onRefused` as a required key, `timerChains` (`:1226-1245`), two `check` rules (`:1169-1172`), two type rules (`:297-304`, `:277-278`), `LINK_REFUSED`, the diagram suffix, and the only non-local rule in the library: adding a timer to machine A turns machine C's existing rollback link into a catalog error two hops away (`convex/machine.test.ts:470` shows that message). Section 8.
8. **Two label systems for prose the page could own.** `labels` (`:88`), state `label` (`:90`), `eventLabel`/`notAccepted` (`:689-703`), a runtime check (`:1143`) and a type check (`:331`), to turn `EDIT` into "Edit it" inside a refusal sentence.
9. **`expectedState` is a status, an option and a comparator for a race the README admits it can't fully see.** Marginal; delete or keep, but it's a concept to learn.

**Convex fit**

10. **`inspect` subscribes a query to scheduled-job state.** `:867` reads `db.system.get(timer.job)` per timer, so `nextSteps` re-runs on every job transition (pending, inProgress, success) for every timer on the row. Read the job state only on request, or leave it to `overdueTimers`.
11. **`overdueTimers` uses `Date.now()` in a query (`:1070`).** Fine as a one-shot for an operator; as a subscription it never advances. Say so in its comment.
12. **`AppCtx` still exposes `runMutation` (`:369`)** while the README's "Not supported" table says an effect must not call it. `Omit` it from `AppCtx`: a compile error beats a table row.

**API clarity**

13. **Two error vocabularies, two not-found behaviours.** `Rejected.code` is lowercase (`:379`), thrown codes are uppercase (`:443`); `inspect` returns `null` for a missing row (`:841`) where `send` throws `NOT_FOUND` (`:934`).
14. **`callers` in the rules, `roles` in the manifest and prose** (`:86` vs `:429`). One word.
15. **`project.events` (validators, `:405`) and `rules.events` (declarations, `:87`)** share a name and differ in shape.
16. **`LinkRule.onRefused?` is optional in the type (`:75`)** and required by the mirror. Anyone reading the type gets the wrong idea; the comment carries the truth.

## 4. Simplicity

What an agent must learn to write a new machine today, counted as distinct ideas:

1. The union with `kind` on `state` or `<name>State`; one member per state with only its data.
2. `...machineTables`.
3. Rules: `name`, `table`, `field`, `history`.
4. `callers` with a "why not", and the `callers` code getting `{ id, row }`.
5. `events` grouped by sender: role, `server`, machine name; one group per event.
6. `labels` and state `label`.
7. `guards` with a "why not", and their code getting `{ db, auth }`.
8. `states`, including `start`; every member needs rules; a final state has no `on` and no timers.
9. Transitions: `to`, stay (no `to`), re-entry (`to` own state), `guard` or a list, `effect`, `sends` with `onRefused`, `creates`, ordered lists with `[else]` and the "unguarded only last" rule.
10. Timers: `after` and `at`, and the three behaviours in 3.6.
11. Effects return the whole next state, typed exact; they get a guarded db and a `create`.
12. Links: `links["machine.EVENT"]` with `targets` and `payload`; `from` on the receiver; `LINK_TARGET`; depth and budget.
13. The catalog, `timers: internal.machines.fire`, and the `Machines<typeof schema>` annotation.
14. The two builders in `functions.ts`, the internal brand, and that `server` events need it.
15. `create`, `send`, `inspect`, `purge`; `done`, `rejected`, `stale`; `expectedState`.
16. `events` vs `startEvents` validators.
17. History kinds, `history: false`, `pruneHistory`; `overdueTimers`, `rearmTimer`.
18. The rethrow rule and `CONCURRENT_SEND` (await each in turn).
19. Three lint rules and the disable reason.
20. Fourteen error codes.
21. The "Not supported" table's workarounds (`as const` spreads, composite answers).

Deletions and merges, with what each saves:

- **Delete `rollback`.** Links are fire-and-forget; a refusal is recorded as `ignored`. Goes: `onRefused`, `timerChains`, `:1169-1172`, `:277-278`, `:297-304`, two type probes, the diagram suffix, README decision 1, and the non-local rule. Keep one throw for a created child whose start refuses. Roughly 70 lines and one error code. Trade: cross-machine agreement becomes a guard on the sender, which the diagram shows as `[inStock]`, instead of a receiver veto it can't show.
- **Delete re-entry.** `to: own` is stay. Five lines, one concept, and the diagram ambiguity in 7 disappears.
- **Delete `labels` and `label`.** `inspect` returns names; refusal reasons use names; the page owns words. About 25 lines, two rules keys, one runtime check, one type rule.
- **Delete `expectedState`.** About 10 lines and a status. Marginal.
- **Consider one machine per table.** `field`, `StateFieldsOf` (`:118-127`), `machinesOn`, the three-phase `birth`, the sibling check (`:1003`) and `owned` as a map of lists go, about 50 lines and the "parallel regions" concept. Only fixtures use two machines on a row. Trade: a second region is a second table. Do it only if none of the ten scenarios needed it.
- **Merge `LINK_DEPTH` into `LINK_BUDGET`.** A runaway cycle fails at 100 instead of 8; six lines and a code. Marginal.
- **Keep:** the brand, `purge`, the write guard, `creates`, `at` timers, history kinds, the operator queries, `Exact`, and the `Validate` mirror (it's what makes the rules self-correcting in an editor).

A fundamentally simpler version keeps the shape (rules as data, code by name, because the diagram needs the data) and removes the rules above. The version machine would read:

```ts
export const version = defineMachine(schema, {
  name: "version", table: "versions",
  events: { server: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} }, project: { BUILD: {}, CANCEL: {} } },
  guards: { hasFallbackModel: "There's no other model left to try." },
  states: {
    start: { on: { BUILD: { to: "building", effect: "firstModel" } } },
    building: {
      timers: { TIMED_OUT: { after: BUILD_TIMEOUT_MS } },
      on: {
        SUCCEEDED: { to: "ready", effect: "finish", tells: ["project.BUILD_SUCCEEDED"] },
        FAILED: { to: "failed", effect: "refundFailure", tells: ["project.BUILD_FAILED"] },
        TIMED_OUT: { to: "timedOut", effect: "refundTimeout", tells: ["project.BUILD_FAILED"] },
        TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel" }, // stays; a timer here fires again from now
        CANCEL: { to: "cancelled", effect: "refundCancel" },
      },
    },
    ready: {}, failed: {}, timedOut: {}, cancelled: {},
  },
}, {
  guards: { hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined },
  effects: { /* as today */ },
  links: { "project.BUILD_SUCCEEDED": ({ row }) => row.projectId, "project.BUILD_FAILED": ({ row }) => row.projectId },
});
```

No `onRefused`, no `labels`, no re-entry, `links` is just the resolver (a `{ targets, payload }` object only when a payload exists), and a refused link is a history row. The runtime loses `timerChains`, the rollback branches in `deliver` and `check`, and the re-entry branch in `syncTimers`. Everything else stays.

## 5. The author's three doubts

**(a) The rethrow.** Keep it, and narrow it. The principle is right: a step that wrote and then threw must not commit, and only a transaction boundary or a rethrow can guarantee that. But poisoning the transaction on `NOT_FOUND`, `INVALID_EVENT`, `INTERNAL_ONLY`, `UNKNOWN_STATE` and `CONCURRENT_SEND` is a surprise with no payoff. Both probed cases in 3.1 fail a mutation that has nothing half-done. Record the failure only once an effect has started. On scope: it's right that only the app's builders do it. The raw builders and `t.run` are for tests and the library, and `fire` doesn't catch. Say it in the doc comment on `send` (`convex/lib/machine.ts:410`), not only in the README, since that's where an agent reads.

**(b) `_creationTime` order.** The behaviour is real and I found it in the backend source, not just on a local run: every user insert takes `self.tx.next_creation_time.increment()` (`crates/database/src/transaction/user_facing.rs:159`), and `CreationTime::increment` steps to `ts_ms.next_up()`, the next representable float (`crates/common/src/document.rs`). So within one transaction it is strictly increasing by construction, and convex-test matches (probed: ten inserts, strictly increasing, steps of about one microsecond). It is not documented, and nothing in the docs promises it. My call: accept it and don't add the counter. Nothing in the library decides anything from history order; the only thing at stake is whether a step's row and its links' rows read in the right order, and `by: "version:<id>"` disambiguates even then. A per-transaction counter would be a second sort key: it can't order across transactions without `_creationTime` anyway, so it needs a composite index for a cosmetic property. Name the two source files in the README's decision 6 so a future reader knows what to re-check.

**(c) `inspect`'s payload Proxy.** Probed on `canAffordEdit`: a guard reading `event.prompt` answers `needs_input`; the same guard written as `({ ...event }).prompt` or `Object.keys(event).includes("prompt")` answers `false` with `guard_blocked`. That's a wrong answer, not a missing one, and a page would grey the button out. The Proxy at `:660-665` only traps `get` and `has`. Add `ownKeys` and `getOwnPropertyDescriptor` traps that throw `NEEDS_INPUT` too: that covers spread, `Object.keys`, `JSON.stringify`, `for...in`, `hasOwnProperty` and destructuring. The only guard that then answers without the payload is one that never touches the event, which is the right answer. Three lines and a test with a spread. The deterministic alternative (every payload event is `needs_input` unless given) is simpler but makes Let's Build It's EDIT button need a dummy prompt to be greyed out for credits, which is worse than the Proxy. Also note `to` for a `needs_input` answer is the first candidate's (`:855`), which is a guess when the list branches.

## 6. The scenarios' asks

- **Typed link targets and payloads (7 of 10): leave, document a pattern, and type `targets` a little.** Decision 9's reasoning holds; a third type parameter and the import cycle aren't worth it. Most payloads vanished with `from`. Pattern: a shared validator constant in a contracts module; the receiver puts it in `events`, the sender annotates `payload: (): ObjectType<typeof contract> => ...`. Cheap library change: type `targets` as `GenericId<TableNamesInDataModel<DM>>` instead of `string` (`:254`). If payloads turn out common across the ten, the cycle-free way is a sender-side `tells: { project: { BUILD_FAILED: {...} } }` that the catalog checks is deep-equal to the receiver's `events[sender]` at load. Not now.
- **One event from several senders (2): leave, and change the README's pattern.** A composite role whose check ORs (`callers: { staff: "..." }`, `staff: isOwner || isAdmin`) is one event, one edge, one transition. The current "two event names" advice doubles the diagram. Cost: history says `staff`, not which.
- **Children created at birth (2): leave; document "born, then first step".** The parent's ID doesn't exist during start effects, which is why starts can't create. A fourth birth phase is more machinery for what `creates` on the first step does already. The other route is the endpoint creating children by a role start event after the parent; no link exists, so no arrow, which is honest.
- **Protected shared fields like `plan` (2): leave.** Spread the field into every member of the union. It's then state, protected by the guard, indexed as `state.plan`, and changed only by an event, which is what a plan change is. Extending the write guard would need a second db variant so effects could write what mutations can't.
- **Webhook dedupe (2): document.** `convex/projects.ts:37-38` is the whole pattern. A library option would need a table and a retention policy, for two lines.
- **KYC suspend and restore (1): leave.** The "target in the data plus a guarded list" workaround is correct. One scenario doesn't pay for history states.

## 7. The diagram

Cases where the drawing and the behaviour differ:

- **Stay-put and re-entry draw identically.** `mermaid.ts:60` draws `item.to ?? item.from`, so `STAY: {}` and `AGAIN: { to: "here" }` both become `here --> here : X (anyone)` (probed). One keeps the state's timers, the other restarts every `after` timer. The same root hides that `building --> building : TRY_FALLBACK` keeps the deadline while `watching --> watching : TICK after 1 second` re-arms it from now. Deleting re-entry removes the first; the second needs a word on the edge (`again`) or the README.
- **`on: {}` draws as a dead end with no `[*]`** and isn't final (3.3).
- **A declared timer may not be pending.** An `at` timer its state refused is spent (`:1048`, `:943`); the state still draws `STALLED at deadline`.
- **`sends CANCEL to version` may send to nobody or to a hundred.** `targets` returning `[]` or a list is code the diagram can't show; the fixture `room` fans out, the drawing is one edge.
- **`creates a version by BUILD` may create several.** Same.

Things the code does that the diagram can't show: forced `purge` leaves any state; `history: false`; `expectedState`; `CONCURRENT_SEND`; the link budget and depth; the rethrow; and the linked diagram's dedupe (`mermaid.ts:76-79`), which folds three transitions sending one event into one arrow, as the README says.

## 8. The single change that would most improve it

Delete `rollback`. Links become one rule, "the library tells the receiver after the step is saved, and a refusal is recorded", instead of a required choice per link, a static rule for timers, and a catalog walk that can fail a machine two hops from where a timer was added. It removes about 70 lines, one error code, two type rules, and the only non-local constraint in the library, and it costs nothing the example or the ten scenarios appear to use. Agreement between machines becomes a guard on the sender, which is the one thing the diagram already knows how to draw.

Verification: the repo's own `npm run check` passed (77 tests, 102 lint tests, diagrams current). Eight probes ran from a copy at `/tmp/v5probe`; no file in the repo was changed.

Nothing needed from you right now. The review is finished.
