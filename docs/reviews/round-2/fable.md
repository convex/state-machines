All three probes reproduced, and the repo's own `npm run check` passes (63 tests, 114 lint tests, diagrams current). Here is the review.

## 1. Verdict

Clearly better than v3: the lost update, the raw delete, timer retries, receipts and the component are gone, and births, roles, limits and runtime validation are real. I would not use it yet in an app with timers and links, because two paths wedge a row for good (a timer whose transition stays in its state is silently disarmed, and a row removed under a rollback link leaves its parent undeletable) and `rearmTimer` repeats the second one forever. It is not as simple as it could be: four entry points plus a lint rule to police two of them, a 200-line type mirror that every new option must be threaded through five places, and a refusal default that the example itself gets wrong on three of its four links.

## 2. Round-1 issues not fixed, or fixed badly

- **Deleting a row (Fable 1, Muse 1) is fixed and replaced by a new trap.** `remove()` deletes a row that another machine's state still points at, and the default rollback link then makes the pointing row immovable. Reproduced: BUILD, `version.remove(v1)`, then DELETE throws `LINK_REFUSED` at `convex/lib/machine.ts:725` because `apply` at `convex/lib/machine.ts:808` treats a missing receiver as a refusal. The project is stuck in `building`, the 9 credits are never refunded, and `inspect` still lists DELETE as allowed, so #635 ("every step inspect offers, send accepts") is false whenever a link can roll back. Details in issue 2 below.
- **Ordered lists' first-match semantics are still invisible (Astra 6, second half).** `convex/lib/mermaid.ts:50` draws `STALLED [retriesLeft] / backOff` and `STALLED / giveUp` as two equal arrows. Nothing says the second is the fallback. Fix: label the second and later items `[else]`, or number them.
- **Stuck timers (Fable 5, Muse 4, Astra 7) are half fixed.** `rearmTimer` exists, but there is no way to find failed deliveries: `inspect` is per row (`convex/lib/machine.ts:757`), and `machineTimers` has no field to filter on. An operator has to scan the table and `db.system.get` each job. Fix: a `machines.failedTimers(ctx)` query, or store the job's outcome on the timer row when `fire` throws (it can't, it rolls back), so the honest answer is the query.
- **Runtime validation (Muse 3) has one gap left.** `inspect(ctx, id, events)` hands the given events to guards unchecked at `convex/lib/machine.ts:745`. `send` validates at `convex/lib/machine.ts:806`; `inspect` should call the same `checked()`.
- **Astra (c) asked for one sentence in the README:** `expectedState` does not detect a round trip back to the same value. It isn't there.

## 3. New issues in v4, ranked

**Correctness**

1. **A timer whose transition stays in its state fires once and is gone.** `fire` deletes the timer row at `convex/lib/machine.ts:906` before `apply`; then `syncTimers` at `convex/lib/machine.ts:689` only re-arms on a kind change or an `at` field change. Reproduced on the fixture `job` with `TOO_LONG: { effect: "beat" }` and with `TOO_LONG: { to: "running", effect: "beat" }`: one firing, state still `running`, no `TOO_LONG` row, no error, nothing in `inspect`. So a periodic `after` timer (poll every 30 s, nudge every hour) can't be written in v4 in any spelling, and the failure is silent. The same root consumes a guard-blocked timer at `convex/lib/machine.ts:816`: refused once, gone forever. Fix: pass the fired event into `syncTimers` and treat it as due, so a timer's own step re-arms it from now unless the state is left. One parameter, and periodic timers come free. Document the refused case as "re-armed too" or "consumed", but pick one and test it.
2. **`remove` plus a rollback link wedges the parent.** As above. Three fixes, all needed: the LBI `version.CANCEL` links at `convex/project.ts:52` and `convex/project.ts:77` must be `onRefused: "ignore"` (a project deleting itself doesn't need the version's consent); `remove` should refuse to delete a row that is the target of a pending link... which it can't know, so instead make the default explicit (section 5a); and `inspect` should say that the step has rollback links it can't foresee, or the README should stop claiming #635 holds for them.
3. **`remove` can't remove the row you most need gone.** `convex/lib/machine.ts:790` goes through `loadRow`, which throws `UNKNOWN_STATE` if the stored state isn't in today's union, and `clear` at `convex/lib/machine.ts:841` only cancels the timers the current rules say that state has. After a refactor that renames a state or drops a timer, the leftover rows and timer rows can't be cleaned through the library. Fix: `remove` queries `machineTimers` by the `(machine, subject)` index prefix and deletes every row it finds, and skips the union check.
4. **A `to` that returns nothing silently drops a declared link.** `list(undefined)` at `convex/lib/machine.ts:716` is `[]`. Reproduced with `version.CANCEL`'s `to` returning undefined: DELETE reports `done` with `sent: []`, the version stays `building` with its timer armed, credits gone. The types stop a typed return, so this needs a cast or loose code to reach, but the README's "a declared link that's never sent can't happen" is false. Fix: a non-array return that isn't a string throws `LINK_TARGET`; an empty fan-out must be an explicit `[]`.

**Complexity**

5. **Four entry points for one operation.** `create`, `createServer`, `send`, `sendServer` at `convex/lib/machine.ts:354` to `convex/lib/machine.ts:360`, plus a lint rule to keep two of them in internal code. Fold them: the app's `internalMutation` builder in `convex/functions.ts` already runs `machines.guard`; give it an `internalGuard` that adds a brand to the ctx, and let `send`/`create` read it. A `server` event from a public mutation becomes a compile error at the call, with no lint rule and no dependence on the builder's name. Section 5c has the rest.
6. **Transition labels are really event labels, found by first match.** `eventLabel` at `convex/lib/machine.ts:610` takes the first labelled transition for the event across all states, and `inspect` at `convex/lib/machine.ts:749` takes the first candidate's. Two labels for one event, one wins silently. Put labels in one place per event (a `labels: { EDIT: "Edit it" }` map, or beside the payload) and drop `label` from `Transition`.
7. **Every new transition option touches five places:** `Transition`, `TransitionCheck`, `buildManifest`, `check()` and `Manifest` (and `mermaid.ts` for anything drawn). `onRefused` did exactly that. It's the cost of the sentence-typed mirror at `convex/lib/machine.ts:224` to `convex/lib/machine.ts:281`. I wouldn't delete the mirror, but I'd stop adding options until two of those places are merged (`Manifest.transitions` could be `Transition` with defaults filled, so `buildManifest` shrinks to normalisation).
8. **Three reserved words exist only because history overloads its columns.** `app`, `remove` and `removed` at `convex/lib/machine.ts:54` are reserved so `clear` can write them into `by`, `event` and `to` at `convex/lib/machine.ts:845`. A `kind: "step" | "remove" | "refused"` column on `machineHistory` removes three magic strings and the reservations.

**Convex fit**

9. **The lock is per transaction, not per row,** so an effect can't do anything sequentially nested: it can `create` but not `remove` a child, and not `send` to a row it isn't linked to. For "deleting a project removes its versions" the only route is a `deleted` state on the child plus a link, and the version has no such state. Give effects a `remove` beside `create`, declared the same way (`removes: "version"`), or let a link target a `remove`.
10. **The timer mutation is a string path** at `convex/machines.ts:12`. A typo isn't caught at load; it surfaces when the first timer is scheduled. There's no clean fix without the import cycle, so at least `defineMachines` should say so in its error when `scheduler.runAt` fails, or the README should.

**API clarity**

11. **`inspect` lists start-only events for a living row.** The owner test shows `["CREATE", false]` for an existing project. Filter out events that only appear under `start`.
12. **`Inspection.timers[].job` is a job state string** ("pending", "failed", "missing") at `convex/lib/machine.ts:759`. Name it `jobState`.
13. **Two README claims are wrong.** "A step that changes nothing writes nothing" (it writes a history row at `convex/lib/machine.ts:708`; the comment at `convex/lib/machine.ts:822` says the same), and the declared-link claim in issue 4.

## 4. What to delete or merge next

- **Merge `createServer`/`sendServer` into `create`/`send`** via a branded internal ctx, and delete `eslint-rules/server-sends-in-internal.js` and its tests. Fewer methods, stronger check.
- **Delete `label` from `Transition`;** one label per event, one per state.
- **Delete the `onRefused` default.** Make it required on every `sends` entry (section 5a).
- **Merge `clear` into a state-agnostic `remove`** that deletes all timer rows by index prefix (issue 3).
- **Delete `app`, `remove`, `removed` from `RESERVED`** by giving history a `kind` column (issue 8).
- **Keep** the `links` map (section 5b), `linkedDiagram`, the type mirror, and the optional-field lint rule. The lint rule's README paragraph already says it's policy; that's honest enough.

## 5. The three doubts

**(a) Refused links roll back by default, timers included.** Your doubt is right, and the example shows it. A timer's step has no caller to receive `LINK_REFUSED`: the job fails, the timer stays, and `rearmTimer` reruns a deterministic refusal forever. The stray-version case needs a raw write in LBI today, but probe 2 shows the realistic path (`remove`), and any refactor of the receiver's guards creates more. Call: no default. Every `sends` entry says `onRefused: "rollback"` or `"ignore"`, the diagram already shows which, and `check()` refuses a rollback link on a timer's transition with the sentence "nobody gets the error". In LBI all four links should be `ignore`: a version's end is its own fact (the refund has happened), and `isItsBuild` on the project is the defence. Rollback is for links where the sender's new state is meaningless without the receiver's agreement.

**(b) Link code apart from the transition, payload typed only at runtime.** Keep the split; the inference reason is real and I wouldn't fight it. Fix the type hole where both machines are in hand: `defineMachines` has every machine's `~types`, so it can check each `links["m.E"].payload` return against the receiver's `events[sender][E]` and each `to` against the receiver's table, with the same sentence-typed errors as `Validate`, landing on the catalog line. That turns the test-time `INVALID_EVENT` into a compile error. On `from`: keep it as untyped provenance for history and `by`, keep typed IDs in payloads (the receiver's guard is typed by its own validator, which is the right owner), and accept the overlap. Don't try to type `from.id` through the receiver's rules; it forces import cycles.

**(c) `sendServer` enforced by a lint rule.** The security claim is fine (internal functions are the boundary). The lint rule isn't: `convex/eslint-rules/server-sends-in-internal.js:36` matches the builder's *name*, so any app that wraps its builder under another name (the normal Convex pattern; `convex/functions.ts` only passes because it reuses the name) gets a false positive on every call, and a helper called only from internal code needs a disable. Replace it with the ctx brand from issue 5: a compile error, no names. Separately, `sendServer` taking role events without the check is a bypass agents will reach for whenever a caller check is inconvenient. Keep it for the seed, but record which group was bypassed in history (`by: "server"` on an `owner` event is where to look), and say in the README that it's for code acting as the system, not for skipping a check.

## 6. History always on

Agree, make it optional per machine (`history: false`, default on). Nothing in the library reads it any more: receipts are gone, `ignored` is patched onto the row just written, and `SendResult.sent` already carries refusals. A heartbeat machine is exactly where the write per step hurts, and that's also where the stay-put no-change step currently writes a history row against the README's claim. Cost of turning it off: timer refusals and ignored links leave no trace beyond the return value. Say so in the option's comment and move on.

## 7. The single change that would most improve it

Make every link say what a refusal does, and refuse at definition time the one combination that can't be reported: a rollback link on a timer's transition. It closes the stuck-forever class (probe 2 and your doubt a), forces the author to decide per link, shows in the diagram, and would have caught three of the example's four links being wrong.

Nothing needed from you right now. The review is finished; no files in the repo were changed (the probes ran from `/tmp/v4probe`).
