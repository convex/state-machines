## 1. Verdict, in three sentences

Yes, v6 is better than v5, but the new `ignore` behavior can turn a receiver bug into permanently incomplete work reported as successful. I would not use it unchanged in a production app. It is close enough to the intended design that I would fix the execution defects below and make one small deletion, rather than redesign it.

I ran TypeScript, ESLint, all **92 core tests**, all **111 lint tests**, and diagram freshness checks; they passed. The additional reproductions below ran in memory without editing files, using `convex-test` where transactions mattered. I did not inspect the scenario ports or repeat the local-backend timing measurements.

## 2. Round-3 issues not fixed, or fixed badly

### A. The lost-update fix still fails for binary state

**Blocking for the library’s supported `v.bytes()` state data.**

[frozen, machine.ts:450](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:450) explicitly skips `ArrayBuffer`. The comparison at [machine.ts:883](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:883) still compares the returned state against the same input object.

I reproduced this effect:

```ts
change: async (_ctx, { state }) => {
  new Uint8Array(state.data)[0] = 9;
  return state;
}
```

Starting with `[0]`, `send` returned `done`, but the stored buffer remained `[0]`. This is Astra’s round-3 lost-update bug through a different Convex value type.

**Fix:** Keep a separate baseline that callbacks never receive, and compare against that baseline. Freezing objects cannot make an `ArrayBuffer`’s contents immutable. The current example does not use binary state, but the library accepts it.

### B. The narrowed failure tracker misses the timer’s first write

**Blocking rollback-contract defect.**

At [machine.ts:1028](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:1028), delivery deletes the timer before `apply`. However, `shared.wrote` remains false until the transition reaches its effect.

I reproduced an internal endpoint that catches `machines.deliver` throwing from a timer guard:

```text
Endpoint returned: { caught: "guard crashed" }
Machine state:    active
Pending timers:   0
```

The guarded builder committed the timer deletion. Its later scheduled delivery will find no timer and skip it.

The supplied delivery endpoint does not catch errors, so its normal path rolls back correctly. The hole appears when another supported internal handler calls the catalog method and catches the error.

**Fix:** Set `shared.wrote = true` immediately before deleting the matching timer. A caught guard error must then roll back that deletion.

### C. Error sanitization still exposes stored literal values

**Blocking privacy defect in the malformed-state path.**

[checked, machine.ts:624](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:624) forwards `ValidationError.message` into a client-visible `ConvexError`. Literal-validation errors include the actual value.

With a known state kind containing an invalid literal field, I reproduced:

```text
UNKNOWN_STATE:
... Expected `normal`, got `"PRIVATE_VALUE"`.
```

The machine’s caller check returned false, but `inspect` validates the row at [machine.ts:816](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:816) before checking roles.

This requires malformed stored state, such as during an import or migration with validation disabled. That is explicitly the case `loadRow` claims to handle safely.

**Fix:** Return a fixed, sanitized validation message. Do not pass through validator messages containing actual values.

I would not reopen the accepted decisions on history ordering, payload-free links, optional history, or operator responsibility for inbound references. They are limitations or tradeoffs, not additional blockers I found.

## 3. New issues in v6, ranked

### 1. P1, correctness: `ignore` can permanently strand the example project

**Blocking.**

The catch-all at [machine.ts:802](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:802) converts a receiver bug into an ignored diagnostic. The sender returns `done`, so [projects.ts:50](/Users/m5-mike/dev/me/convex-native-v6/convex/projects.ts:50) records the report as consumed.

I injected a failure into the project receiver’s state write and called the real `projects.report` endpoint:

```text
First SUCCEEDED report: done, building → ready
Version:                ready
Project:                building
Version timers:         0
Report receipts:        1

Retry after removing the fault: duplicate
```

There is no remaining watchdog, and retrying the report cannot repair the project. A fresh report ID also cannot repeat `SUCCEEDED` on the final version.

**Fix:** Isolate business refusals only. Let unexpected exceptions fail the sender’s mutation. Preserve the sub-transaction so a receiver’s refused downstream rollback link can undo its branch without undoing the sender.

Do not fix this by weakening report deduplication. The wrong success result originates in delivery.

### 2. P2, correctness: rolled-back receiver branches replenish the effective link budget

**Blocking for bounded execution.**

At [machine.ts:800](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:800), the parent receives the remaining budget only when `runMutation` returns. If the receiver performs downstream deliveries and then throws, those consumed hops disappear from the parent’s accounting.

My reproduction used:

- Two ignored receiver branches.
- Each branch performed 60 rollback deliveries.
- Each then encountered a refused rollback link.

Result:

```text
Top-level result:       done
Leaf effects executed: 120
Leaf writes committed: 0
```

That exceeds the advertised 100-link limit, even before counting the branch and refused deliveries. Rolling back writes does not undo the work already executed.

**Fix:** Carry the remaining budget in the structured refusal error crossing the sub-transaction boundary, and update the parent’s budget when catching it. Unexpected errors and depth/budget exhaustion should propagate, not become ignored business outcomes.

### 3. P2, correctness: the example accepts infinite credits

**Blocking if this endpoint is deployed.**

[projects.ts:70](/Users/m5-mike/dev/me/convex-native-v6/convex/projects.ts:70) rejects zero, negatives and `NaN`, but accepts `Infinity`.

I called `addCredits` with `Infinity`; the stored balance became `Infinity`. Subsequent build charges cannot reduce it.

**Fix:** Validate both the incoming amount and resulting balance:

```ts
const next = account.credits + credits;

if (!Number.isFinite(credits) || credits <= 0 || !Number.isFinite(next)) {
  throw new ConvexError({
    code: "INVALID_CREDITS",
    message: "Credits and the resulting balance must be finite.",
  });
}
```

### 4. P3, definition correctness: empty transition lists evade the final-state check

**Nonblocking validation cleanup.**

The `on: {}` check at [machine.ts:1131](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:1131) accepts:

```ts
here:  { on: { GO: [] } },
there: { on: { GO: { to: "here" } } },
```

I confirmed that `here` has zero manifest transitions but `final: false`. It is a dead end that ordinary `purge` refuses.

**Fix:** Reject empty transition arrays at definition time, including start transitions.

### 5. P3, complexity: the remaining timer-specific link prohibition has no consistent safety benefit

**Nonblocking simplification.**

The restriction at [machine.ts:1154](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:1154) bans direct rollback links from timers, while a timer’s effect or child creation can still fail and require rearming.

**Fix:** Remove this special rule. A timer should follow the declared refusal policy, with the existing failed-job diagnostics and rearm mechanism.

### 6. P3, API clarity: operator methods require the brand only at runtime

**Nonblocking type cleanup.**

`deliver`, `rearmTimer`, `overdueTimers` and `pruneHistory` accept `StepCtx<DM>` at [machine.ts:1019](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:1019), unlike `purge`’s explicit `InternalCtx` requirement. Runtime checks prevent unauthorized execution, but callers miss the intended compile-time feedback.

**Fix:** Add `& InternalCtx` to those signatures. Restrict [DeliveryRef, machine.ts:556](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:556) to an internal mutation reference too.

## 4. Simplicity

**The one further feature cut I would actually make is deleting the timer-specific rollback prohibition.**

That removes `RollsBack`, its conditional validation, and the `Timer` type parameter threaded through transition checking, plus the runtime prohibition. Roughly **10–20 implementation/type lines**, associated tests, and one exception an agent must remember.

I would also remove the catch-all interpretation of `ignore`, as described above. That is primarily a semantic simplification: “a refusal may be ignored; a bug fails the operation.” Implementing structured refusal propagation may add a few lines.

I would keep:

- Explicit `ignore` versus `rollback`.
- The phased birth of sibling machines.
- Declared `creates`.
- Both timer forms and the operator recovery methods.
- The rules/code split and linked overview.
- `results` validators.

I do not see another substantial deletion justified by the reviewed code. Line-count reduction should not drive another redesign.

## 5. The author’s three doubts

### (a) Should `ignore` isolate bugs and exhausted limits?

**No. Isolate refusals only.**

The example reproduction makes the decision concrete: swallowing a receiver bug consumes the successful report and removes the sender’s recovery path.

Use a structured library refusal error for downstream rollback refusals. Catch that specifically at the ignored boundary, preserve its budget accounting, and rethrow everything else. Do not classify errors by matching message strings.

Keep the sub-transaction. Convex explicitly documents that a nested mutation’s writes roll back when it throws, within the enclosing transaction. That is the mechanism needed here. [Convex mutation context documentation](https://docs.convex.dev/api/interfaces/server.GenericMutationCtx#runmutation)

For timer failures, this means the existing failed-job and `rearmTimer` path remains relevant. `ignore` should not silently turn programmer errors into completed work merely to avoid operator recovery.

### (b) Keep `project.results.*`?

**Keep them.**

The library owns these result shapes. Making every app duplicate their validators creates another place for API drift, especially for `created`, refusal codes and inspection results.

The implementation occupies roughly ten lines at [machine.ts:850](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:850). That is a reasonable cost.

### (c) Rely on the nested-call cap matching `LINK_DEPTH`?

**Keep a logical depth limit, but do not treat matching numbers as a composability guarantee.**

Logical link depth and Convex call depth are different:

- Rollback links consume logical depth without making nested calls.
- Ignore links consume both.
- An enclosing mutation’s `runMutation` has already consumed platform depth.

Using your reported eight-call cap, a chain can therefore succeed directly and fail when called through another mutation.

The production problem is swallowing that failure and reporting success. After fixing (a), exceeding the platform limit becomes an explicit transaction failure. Document the library limit as an upper bound subject to Convex’s remaining call depth, and test both direct and nested entry on the backend.

Your measured 0.5 ms isolation overhead would not make me reject this design. At 100 deliveries, that component alone is approximately 50 ms, so large fan-outs deserve measurement; ordinary short chains do not justify replacing sub-transactions.

## 6. The diagram

It can claim **one-to-one correspondence with declared local transitions**. It cannot claim to show every successful end-to-end execution.

The remaining concrete gaps are:

- **Empty transition lists create an undrawn dead end that is not final.** Reject them as described above.
- **A `sends` declaration means zero to many recipients.** [mermaid.ts:49](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/mermaid.ts:49) does not communicate that cardinality. State `0..N targets` once in the legend.
- **Timer arrows do not establish that a timer is currently pending.** The generated legend at [scripts/diagrams.ts:30](/Users/m5-mike/dev/me/convex-native-v6/scripts/diagrams.ts:30) still omits spent refusals and failed deliveries awaiting rearm. Add those sentences, alongside cancellation on exit and moving an `at` deadline.
- **Sibling starts are coupled.** Individual diagrams show separate birth arrows, while [birth, machine.ts:604](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:604) requires every machine on the row to admit the birth. Mark shared-table machines as co-born.
- **Failure boundaries need precise wording.** The legend’s “sender stands whatever it does” at [docs/diagrams.md:7](/Users/m5-mike/dev/me/convex-native-v6/docs/diagrams.md:7) must change with refusal-only isolation. Link resolution and invalid target errors already fail the sender outside the receiver’s sub-transaction.

Callback internals, resolved target IDs and runtime outcomes do not need to be drawn. Define the promise around the declared rules and explain those limits once.

## 7. Before production

These are my complete blockers from this review:

| Scope | Required change | Location |
|---|---|---|
| Library and example | Ignore only structured business refusals; propagate receiver bugs and resource-limit failures. | [machine.ts:796](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:796) |
| Library | Preserve consumed link budget across rolled-back refusal branches. | [machine.ts:800](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:800) |
| Library | Mark timer deletion as a write before guards can throw, so catching delivery errors cannot commit it alone. | [machine.ts:1028](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:1028) |
| Library’s binary-state support | Keep a callback-inaccessible comparison baseline so mutable buffers cannot silently lose updates. | [machine.ts:450](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:450), [machine.ts:883](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:883) |
| Library | Sanitize validation errors without forwarding actual stored values. | [machine.ts:624](/Users/m5-mike/dev/me/convex-native-v6/convex/lib/machine.ts:624) |
| Deployed example endpoint | Reject nonfinite credit amounts and resulting balances. | [projects.ts:70](/Users/m5-mike/dev/me/convex-native-v6/convex/projects.ts:70) |

Each needs its reproduced failure covered by a regression test. The optional simplifications, tighter operator types and diagram wording are not additional production blockers.

## 8. The single change that would most improve it

**Make `ignore` mean “ignore a business refusal,” and let unexpected exceptions fail the sender.**

That restores a usable retry boundary, prevents the demonstrated permanently building project, and makes `onRefused` describe its actual behavior.

Nothing needed from you right now. The review is finished; no files were edited.

Next turn, I’d turn these six blockers into regression tests and a minimal patch.