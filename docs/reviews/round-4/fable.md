# Round 4: v6

Checked: `npm run check` passes on the repo (92 tests, 111 lint tests, diagrams current). One probe ran from a copy in /tmp. No file in the repo changed.

## 1. Verdict

Better than v5: every round-3 bug I could re-trace is closed with a test, the five deletions were the right ones, and the library is smaller. I would not use it in a real app yet, for two reasons: an `ignore` link now swallows a receiver's bug and leaves the receiver silently wedged with no retry and no operator surface, and the internal brand can be borrowed by any public mutation in one line. It is close to as simple as this feature set allows; the one piece of real intricacy left is the depth-and-budget protocol carried across the sub-transaction boundary, and fixing the first problem above shrinks it.

## 2. Round-3 issues not fixed, or fixed badly

- **The privileged boundary moved, it didn't close (Fable 3.2, Muse §2).** The raw db is behind a `WeakMap` now, but `machines.internal` is a public property of the catalog (`convex/lib/machine.ts:1011`), and its `input(ctx).ctx` returns a ctx with the brand. Probed through a real `customMutation(rawMutation, machines.guard)` endpoint called as an unrelated identity:

  ```ts
  const branded = { ...ctx, ...machines.internal.input(ctx).ctx };
  await version.send(branded, versionId, { type: "SUCCEEDED" });
  // → { status: "done", from: "building", to: "ready" }
  ```

  That is exactly what `convex/test.setup.ts:20` does on purpose. README:71 says "however a call is spelled, a public function can't reach them": false. Fix in §7.
- **`onRefused?` is still optional in the type (Fable 16).** `convex/lib/machine.ts:79`. The comment carries the truth; the type lies.
- **`project.events` and `rules.events` still share a name (Fable 15).** `:360` vs `:91`.
- **State data still draws without optionality (Muse §7).** Payload fields get `?` at `:1085`; state fields don't at `:1081`. The fixture room's `open : inside, lastLeft` hides that `lastLeft` is optional.
- **`apply` still reports the pre-link `to` (Muse 3.2, second half).** `:887` returns `next.kind` after links that may have moved the same row (a sibling machine, or ping's self-link).
- **Four validation walks (Fable §2).** `Validate`, `check`, `linkProblems`, the catalog body. Down from five. Structural; I'd leave it.

## 3. New issues in v6, ranked

**Correctness**

1. **`ignore` swallows the receiver's bugs, and the receiver wedges silently.** `convex/lib/machine.ts:796-804` catches everything the nested delivery throws. In Let's Build It: the version's SUCCEEDED step ends, then `useBuild` throws (a bug, a bad deploy). The version is `ready`, the project is `building` forever with `building: v1`. The pipeline's retry is `duplicate` or `NOT_ACCEPTED`. `overdueTimers` shows nothing, because nothing failed. The only trace is an `ignored` row nobody queries, and there is no redelivery function for a link as `rearmTimer` is for a timer. The generic reproduction is already in the suite: `convex/machine.test.ts:496` asserts a stands with `n: 1` and b is untouched. v5 failed the mutation, and the caller retried after the fix. Fix: §5a.
2. **The sender's own limits are inside the same catch.** `hop` is called at `:797`, inside the `try`, so the sender's 101st link is recorded as `ignored` and the step returns `done`. `convex/machine.test.ts:536` asserts that 100 of 101 guests heard the room close and the step succeeded. A fan-out that outgrows the budget truncates silently in production. Fix: move `hop` above the `try`; `LINK_BUDGET`, `LINK_DEPTH` and `LINK_TARGET` are the sender's mistakes and should fail the sender's step as they do for `rollback`.
3. **`deliveryArgs.link` lets any branded caller forge a machine event with any `from.id`.** `:552`, `:1030`. Guards like `isItsBuild` trust `from.id`. Internal-only today, so low, but with the brand hole above it is reachable from public code. Fixing the brand fixes this.
4. **`next` reaches link resolvers unfrozen.** `:787` passes the effect's returned object; a resolver that assigns to it changes the `to` recorded at `:807` and returned at `:887`. One word: `frozen(next)`.
5. **History order across the sub-transaction boundary is unverified.** README:158's argument is about one transaction's `next_creation_time`. A sub-transaction may fork and merge that counter. The case: the receiver's `step` row is written in the nested transaction, the sender's `ignored` row in the parent afterwards. Measure both on the local backend and add it to the re-check note. Cosmetic unless they tie.

**Complexity**

6. **The depth-and-budget handoff is now the most intricate thing in the file.** `:797-800` and `:1023-1035`: the sender decrements, passes `budget` down, the receiver starts from it, returns what's left, the sender overwrites its own, but only on success. If the receiver threw, its spent links don't count. It works, but it's a protocol across a function boundary for a bound Convex already enforces per transaction. See §4.

**Convex fit**

7. **Each ignored link is a separate function execution.** The installed package's own contract (`node_modules/convex/dist/esm-types/server/registration.d.ts:103-110`): a sub-transaction, rolled back on throw, with "argument and return value validation, and creating a new isolated JS context." Your 1 to 1.5 ms matches. A 100-row fan-out is 100 executions per step, and per a Convex forum thread nested calls are billed as calls; I could not confirm that in docs. Say in the README that a wide fan-out should schedule.
8. **Convex 1.41+ gives nested `runMutation` a `transactionLimits` option.** Not needed; mentioning it because it exists if a receiver ever needs capping.
9. **`LINK_DEPTH` equals Convex's cap.** §5c.

**API clarity**

10. **"ignore" now covers four outcomes:** refused, missing, threw, out of budget. The legend in `docs/diagrams.md:7` says "whatever it does", which is honest but is the symptom of issue 1.

## 4. Simplicity

Cuts I'd actually make:

- **Lower `LINK_DEPTH` to 4 and drop the inherited budget.** Each `ignore` receiver gets a fresh `LINK_BUDGET`; depth alone bounds the chain, and Convex's transaction limits bound the total. `deliveryArgs.link` shrinks to `{ machine, id, depth }`, `:800` and the `budget` return go, and README:151's "the two meet" paragraph goes. About 15 lines and the only cross-boundary protocol.
- **`startEvents`** (`:362`, `:907`). Nothing in the app uses it; `createProject` hardcodes CREATE. 4 lines.
- **`linkedDiagram`** (`mermaid.ts:69-83`). A deduped box overview that the per-machine diagrams already contain. About 15 lines and a test. You kept it deliberately; I'd still cut it.
- **Two machines on one row** is the one large optional cut, about 50 lines and a concept: `field`, `machinesOn`, the three-phase `birth`, the sibling start check. Only if neither scenario set uses it once the ports land.

Everything else is at its floor for the features you've fixed. Further simplicity is a feature decision, not a code one.

## 5. The author's three doubts

**(a) Isolate everything, or refusals only.** Refusals only. The two worlds: in v6 a receiver's bug is undone, the sender's step stands, and the receiver is stuck with nothing retrying and nothing surfacing it. In the alternative the sender's step fails: a timer shows in `overdueTimers` as a failed job and `rearmTimer` runs it after the fix; a server event's caller retries; a client sees an error. Visible wedge beats invisible wedge every time. Keep the sub-transaction, because a nested rollback link's `LINK_REFUSED` is a legitimate "no" that arrives after the receiver already wrote, and only the sub-transaction can undo that cleanly. The change is the catch at `:802`: rethrow unless the error is a `ConvexError` with code `LINK_REFUSED` (README:150 says the data survives the boundary), plus `hop` above the `try`. A missing receiver is already a refusal at `:868`. Then `ignored` rows mean only "refused", the legend simplifies, and the test at `machine.test.ts:496` flips to assert the step failed.

**(b) `project.results.*`.** Keep. They are ten lines (`:850-859`), and the two shapes an app can't write by hand without drifting are the `kind` union and `created` keyed by every machine table in the schema. A hand-written `returns` that drifts fails at runtime in production, which is the worst place.

**(c) Relying on the nesting cap.** Three problems. The cap of 8 is undocumented: it isn't on the limits page, and the sub-transaction contract itself lives only in the ctx type's doc comment, not the website. The match holds only for a top-level mutation; a step reached through `runMutation` (a component, or an app's own sub-mutation) hits Convex's error first, and under today's catch that error is recorded in history as "Cross component call depth limit exceeded", a message the library doesn't own. And the cost is fine. Fix: `LINK_DEPTH = 4`. No real chain is longer than three, the library's own error always fires first, and the README loses a paragraph it shouldn't have to carry.

## 6. The diagram

- **Optional state data isn't marked.** `machine.ts:1081` vs the `?` that payloads get at `:1085`.
- **The `after` legend is slightly over-general.** It says the timer counts "again from each firing while the row stays in it"; it re-arms only when the fired timer's own transition stays (`:765`, `event === fired`), not when another event's step stays.
- **`sends X to Y (ignore)` hides what fails the sender.** A bad resolver (`LINK_TARGET`, `:789`) fails the step even under `ignore`; a receiver's crash doesn't. With §5a both read correctly from the one word.
- **Cardinality of `sends`** is 0 to N from code the manifest can't see. `creates 1+` says so; `sends` doesn't. Inherent, but worth one word in the legend.
- Not drawable and inherent: `history: false`, forced purge, budget and depth, `CONCURRENT_SEND`.

## 7. Before production

Blocking:

1. **`convex/lib/machine.ts:796-804`:** narrow the `ignore` catch to refusals and move `hop` out of the `try` (§3.1, §3.2, §5a). A plain bug in a receiver must not produce an unrecoverable silent wedge.
2. **`convex/lib/machine.ts:1011`, README:71:** close the brand. The clean version: `defineMachines` takes the raw builders and returns the finished `mutation` and `internalMutation` itself, so no `input` customization is exposed and `functions.ts` becomes two re-exports. Tests get a test-only hook. The cheap version: a lint rule that refuses `machines.internal` anywhere but `machines.ts` and `functions.ts`, and a README sentence that drops "however a call is spelled".

Conditional: `LINK_DEPTH` (`:428`) is blocking only while item 1 stands, because the Convex cap's error is currently swallowed. After item 1 it's a cleanliness fix.

Nothing else blocks.

## 8. The single change that would most improve it

Make `ignore` mean "a refusal is ignored" and nothing more. It restores the one property v5 had that v6 lost, that a bug fails loudly where someone will retry it, keeps the sub-transaction for the case that needs it, shortens the diagram legend to one honest sentence, and lets `LINK_DEPTH` and the inherited budget shrink to a depth counter.

Sources consulted: the installed convex 1.46.0 type declarations, the [Convex limits page](https://docs.convex.dev/production/state/limits), the [1.41.0 changelog](https://ship.convex.dev/changelog/convex-1-41-0) for `transactionLimits`, and a [Convex forum thread](https://discord-questions.convex.dev/m/1281660927564976199) on per-call billing of nested calls, which I treat as unverified.

Nothing needed from you right now. The review is finished.
