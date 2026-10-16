## 1. Verdict, in three sentences

Yes, v5 is better than v4, but its rollback guarantee still has a hole and ordinary, type-valid effects can silently lose updates. I would not use it in a real app until those execution bugs are fixed. No, it is not as simple as it could be: payload guessing, timer-specific prohibitions, and builder-dependent guarantees add rules without consistently enforcing them.

I ran the type checks, ESLint, all 77 core tests, all 102 lint-rule tests, and diagram freshness checks. They passed; the additional reproductions below ran in memory, with no files edited.

## 2. Round-2 issues not fixed, or fixed badly

| Issue | What remains |
|---|---|
| **Caught errors can still commit partial machine work.** | The failure tracker surrounds public calls at [machine.ts:481](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:481), but the effect-provided `create` calls `birth` directly at [machine.ts:759](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:759). Catching a child’s error inside the parent effect bypasses the tracker. Reproduction below. |
| **Nested mutations still bypass the lock.** | Effects receive `runMutation` through `AppCtx` at [machine.ts:369](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:369). The README calls this unsupported, but the types and runtime hand it to every effect. I reproduced two increments committing as one through two guarded endpoints. Remove `runMutation` from the effect context, both in its type and the actual object. |
| **Links still discard receiver types.** | [machine.ts:254](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:254) accepts string targets and arbitrary payload fields. The runtime validation prevents bad data committing, but an agent’s payload typo can still disable a production transition. Seven scenarios need this; the example having no payloads is not a sufficient reason to defer it. |
| **History ordering still rests on an undocumented assumption.** | [machine.ts:33](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:33) states that creation timestamps never tie. The local measurement supports current implementation behavior, not a library guarantee. See §5b. |
| **The subtransaction rejection contains a factual error.** | [README.md:126](/Users/m5-mike/dev/me/convex-native-v5/README.md:126) says `ctx.runMutation` takes the step out of the caller’s transaction. Convex documents a subtransaction **within the same transaction**, with rollback of the child’s writes if it throws. The extra invocation and validation costs are reasons to reject it; losing enclosing atomicity is not. [Convex mutation context documentation](https://docs.convex.dev/api/interfaces/server.GenericMutationCtx) |

The nested-mutation reproduction was:

```ts
outer: async (ctx, { id, state }) => {
  await ctx.runMutation(internal.probe.inner, { id }); // increments n
  return { ...state, n: state.n + 1 };
}
```

Starting at `n: 0`, both effects ran, but the committed value was `n: 1`. The outer effect overwrote the inner mutation’s update using its earlier snapshot.

## 3. New issues in v5, ranked

These are newly identified findings in this review. The mutable-input bug is not necessarily introduced by v5.

### 1. P1: A caught child-creation error escapes the new rollback protection

**Location:** [machine.ts:747](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:747), [machine.ts:1028](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:1028).

I defined a child whose start effect writes a charge and throws on its first attempt. Its parent does this:

```ts
try {
  await create(child, {}, { type: "MAKE" });
} catch {}

await create(child, {}, { type: "MAKE" });
return { kind: "done" };
```

Through an actual `customMutation(..., catalog.guard)` endpoint, the result was:

```text
Parent result: done
Children committed: 1
Charges committed: 2
```

The successful retry satisfies `created.has(rule)`. Nothing records the earlier failed birth because that error never reaches `exclusive`.

**Fix:** Separate failure recording from lock acquisition. Every effect-provided creation must record a failure before rethrowing, even though it deliberately runs inside the existing lock. The enclosing builder must then reject the mutation after an effect catches that failure.

### 2. P1: Mutating the supplied state silently suppresses persistence

**Location:** [machine.ts:206](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:206), [machine.ts:946](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:946).

This is a valid whole-state effect under the current types:

```ts
increment: async (_ctx, { state }) => {
  state.n++;
  return state;
}
```

I reproduced:

```text
Before: n = 0
send:   { status: "done", from: "active", to: "active" }
After:  n = 0
```

`next` and the supposedly previous `state` are the same mutated object. The equality check concludes that nothing changed.

The same problem can hide changes to an `at` timer’s deadline, because timer synchronization also compares against the mutated previous state.

**Fix:** Keep an untouched snapshot for comparison and timer synchronization. Give callbacks separate, deeply readonly inputs. Type-level readonly alone is insufficient for the runtime guarantee, but it catches the ordinary mistake immediately.

### 3. P2: Periodic timers accept delays that produce immediate rescheduling loops

**Location:** [machine.ts:795](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:795), [machine.ts:1147](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:1147).

I verified that definition validation accepts all of these:

```ts
{ after: 0 }
{ after: -1 }
{ after: NaN }
{ after: Infinity }
```

Combined with:

```ts
timers: { TICK: { after: 0 } },
on: { TICK: {} },
```

the new periodic behavior continually schedules another immediately due delivery. That loop follows from the implementation; I did not run an unbounded scheduler probe.

**Fix:** Require finite, positive `after` values at definition time. Check computed `at` timestamps for finiteness before scheduling; past finite timestamps can remain valid.

### 4. P2: Inspection can confidently select the wrong branch

**Location:** [machine.ts:660](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:660), [machine.ts:849](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:849).

I reproduced this guard:

```ts
positive: (_ctx, { event }) => ({ ...event }).amount > 0
```

With transitions:

```ts
GO: [
  { guard: "positive", to: "yes" },
  { to: "no" },
]
```

Results:

```text
inspect without payload: allowed = true, to = "no"
send with amount = 1:    done, to = "yes"
```

This is worse than merely failing to say `needs_input`: it advertises a specific, incorrect destination.

**Fix:** Delete payload access detection. If an event has payload fields and no concrete event was supplied, report `needs_input` after checking authorization and whether the current state handles it. Do not invent a chosen destination.

### 5. P2: The catalog compares start-transition counts instead of start-event sets

**Location:** [machine.ts:998](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:998).

Two machines on the same row both accept `MAKE`, but one chooses its initial state through guards:

```ts
// First machine
MAKE: [{ guard: "ok", to: "a" }, { to: "b" }]

// Second machine
MAKE: { to: "a" }
```

I reproduced catalog rejection:

```text
their rows are born by one event: their starts must take the same events
```

The strings being compared are `"MAKE, MAKE"` and `"MAKE"`.

**Fix:** Compare sets of event names. Separately validate compatible sender and payload contracts for shared births; equal event names alone do not establish compatibility.

### 6. P2, complexity: The timer-chain prohibition is a partial liveness policy presented as correctness

**Location:** [machine.ts:1226](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:1226), [machine.ts:760](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:760).

The catalog forbids rollback links anywhere reachable from a timer. However, a timer can declare a child creation whose start guard refuses, causing `LINK_REFUSED` and rolling back the timer anyway. Thrown effects also remain fatal.

So the rule rejects intentional atomic coordination without guaranteeing that timers complete.

**Fix:** My preference is to remove the timer-specific prohibition. Keep explicit `onRefused`, failed-job visibility, and recovery. The example’s refund notifications should remain `ignore`; a different application may legitimately require a timed operation and its linked operation to succeed together.

## 4. Simplicity

An agent writing and exposing a machine currently has to understand:

1. Tagged state unions and state-field discovery.
2. Required row fields versus state-owned data.
3. Separate rules and implementation registries.
4. Sender groups, role checks, server authority, and link provenance.
5. Start events versus existing-row events.
6. Ordered transition candidates and guard refusal reasons.
7. Whole-state effect results and exactness restrictions.
8. Staying versus re-entering the same state.
9. `after`, `at`, periodic firing, and spent refusals.
10. Declared creation, the injected `create`, and creation limits.
11. Link routing, per-target payloads, refusal policies, and recursion limits.
12. Catalog registration and shared-row birth rules.
13. Guarded builders, internal branding, locking, and fatal-error tracking.
14. Inspection’s predictive limits and `expectedState`’s value semantics.
15. History, pruning, overdue timers, rearming, and purge.

That is a substantial framework contract. The following reductions target actual concepts, not just line count.

| Change | What it saves |
|---|---|
| **Delete payload-detecting Proxies.** Use conservative `needs_input`. | Roughly 15–25 implementation lines, exception-based probing, and several JavaScript reflection edge cases. |
| **Delete timer-specific rollback restrictions.** Keep explicit policies and diagnostics. | Roughly 35–50 lines across type checks, runtime checks, and graph traversal, plus associated tests. |
| **Normalize transitions once and derive the manifest shape from that representation.** | Roughly 20–40 lines of duplicated shapes/plumbing. More importantly, fewer places to update when adding an option. |
| **Make supported mutation builders the mandatory execution boundary.** | Removes the agent-facing distinction between “same machine call, different rollback guarantees.” This may add a few implementation lines while deleting documentation and testing exceptions. |
| **Remove `implementation` from the public machine API.** Tests can retain the implementation object they supplied. | Only a few lines, but one unnecessary mutable public surface. |
| **Restrict effect contexts to the capabilities effects support.** | Almost no line-count saving. It removes the documented-but-callable `runMutation` escape and its lost-update failure mode. |

These estimates overlap; they are not an additive savings promise.

I would keep the state union, the two bookkeeping tables, explicit refusal policies, and the optional-field lint rule. I would not replace this with a fundamentally different state-machine model. The next simplification should make the existing execution contract smaller and enforceable.

## 5. The author’s three doubts

### (a) Every thrown machine error fails the mutation

**Keep the broad rule, but make it true everywhere the supported API runs.**

Classifying exceptions by whether they happened before the first write introduces another state tracker and another source of mistakes. `CONCURRENT_SEND` also means another operation is still active, so “this rejected call wrote nothing” is not enough to establish safety.

Use returned rejections for ordinary business outcomes and treat thrown machine errors as fatal. Fix nested creation, require the supported builders, and test this behavior through those builders.

The existing concurrency test at [machine.test.ts:356](/Users/m5-mike/dev/me/convex-native-v5/convex/machine.test.ts:356) deliberately commits the first operation after catching the second operation’s failure through `t.run`. That is not evidence for the application’s transaction contract.

### (b) History ordered by `_creationTime`

**Restore an explicit per-transaction sequence.**

I did not reproduce misordering on the installed test backend. The problem is the strength of the claim.

Convex documents that indexes use `_creationTime` as their final ordering field; that does not establish strict insertion-by-insertion increments within a transaction. Its commit-timestamp documentation also distinguishes creation time from commit order. [Index documentation](https://docs.convex.dev/database/reading-data/indexes/), [commit timestamps](https://docs.convex.dev/database/advanced/commit-timestamp)

Record a batch identity and sequence on history facts, with the counter shared across that transaction’s machine calls. Scope the guarantee to execution order within the batch. A bare counter that resets without identifying its batch is insufficient.

This requires only library-history metadata, not bookkeeping on app rows.

### (c) Payload inspection through a Proxy

**Delete it.**

Adding `ownKeys` would catch the demonstrated spread, but guards can also catch the sentinel or otherwise inspect the object indirectly. You are trying to infer arbitrary JavaScript dependencies at runtime.

A conservative `needs_input` is understandable. A confident answer based on an event that cannot pass its own validator is not.

Also narrow the headline claim at [machine.ts:16](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:16): inspection predicts local authorization and transition selection. Effects, creations, and linked receivers can still fail.

## 6. The scenarios’ asks

| Ask | My call |
|---|---|
| **Typed link targets and payloads, 7/10** | **Add it to the library.** Extract receiver event contracts into dependency-free definitions that both the receiver and typed link declarations consume. Keep the implementation split if needed. The rejected third-generic inference strategy does not prove typed contracts are impossible, and contracts need not import machine implementations or create cycles. |
| **One event from several sender kinds, 2/10** | **Document a pattern for now.** Use distinct sender-specific event names with a shared payload validator and transition constant. This preserves provenance and avoids expanding every sender/type calculation. Reconsider if duplicated event names become a repeated usability problem beyond these two cases. |
| **Creating children when a row is born, 2/10** | **Document an atomic initialization pattern.** In one guarded mutation, create the parent, then send an initialization event that declares its children. Throw if initialization is rejected so the parent does not commit half-initialized. Keep start-time sends and creates forbidden until there is a concrete need that this pattern cannot cover. |
| **Protecting shared fields such as `plan`, 2/10** | **Document a state-ownership pattern.** If only machine events may change `plan`, put it inside every state member using a shared validator spread. The existing state write guard then protects it. Do not introduce a second list of protected row fields unless this proves intolerable in actual machines. |
| **Webhook deduplication, 2/10** | **Document a boundary pattern.** The receipt lookup, machine call, and receipt write belong in one mutation. Namespace IDs by provider/source, define whether rejected events count as consumed, and define retention. Those are integration decisions, not state-machine semantics. |
| **KYC suspend and restore, 1/10** | **Document the explicit guarded destinations.** A transition per possible return state is visible, type-checkable, and diagrammable. Use ordinary constants to reduce repetition. Do not add dynamic destinations or general history states for this one case. |

The library should absorb the repeated type-safety need. It should not absorb every repeated piece of application orchestration.

## 7. The diagram

**It is not one-to-one with execution yet.**

The clearest counterexample is at [mermaid.ts:60](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/mermaid.ts:60):

```ts
RESET: {}                 // Keep existing after timers.
RESET: { to: "active" }   // Restart after timers.
```

When both originate in `active`, they generate the same arrow:

```text
active --> active : RESET (anyone)
```

I compared the generated diagrams: they were identical. The runtime explicitly distinguishes them at [machine.ts:949](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:949).

**Fix:** Label self-edges as `stay` or `re-enter`, or use distinct notation with an explicit legend.

There are further limits:

- **Creation cardinality is inaccurate.** The diagram says “creates a child,” but [machine.ts:745](/Users/m5-mike/dev/me/convex-native-v5/convex/lib/machine.ts:745) tracks satisfied declarations with a set. One declaration permits multiple successful creations. Say “creates one or more,” or enforce exactly one.
- **Routing remains opaque.** `targets` can return zero, one, or many rows and branch on data. The diagram shows the declared machine/event relationship, not the resolved recipients or payload.
- **A refused timer disappears without a successful transition.** The state diagram does not show that operational change. At minimum, explain spent refusals and periodic behavior in its timer legend.
- **The manifest is mutable.** `readonly manifest` protects the property assignment, not its arrays and objects. Changing a manifest transition changes the diagram without changing the rules executed by `candidates`. Return an immutable snapshot.

The linked diagram is a dependency overview. Label it as such, and define the one-to-one promise around declared transitions and their execution semantics, not arbitrary callback internals.

## 8. The single change that would most improve it

**Make the failure tracker cover the effect-provided `create` operation.**

That is a small change with a concrete consequence: a caught, failed child birth must never leave its writes committed behind a successful parent step. The current wrapper claims to prevent exactly that class of failure and does not.

Nothing needed from you right now. The review is finished; no files changed.

Next turn, I’d turn the rollback and lost-update reproductions into regression tests before changing the API.