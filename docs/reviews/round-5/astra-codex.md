## 1. Verdict, in three sentences

Round 4’s fixes are mostly present, but a caught child-creation bug can still disappear behind a later link refusal. I would not ship v7 unchanged: that failure-composition hole and one new `inspect` validator regression remain. The design needs two local fixes, not another redesign.

TypeScript, ESLint, all **103 core tests**, all **111 lint tests**, and diagram freshness checks passed. I reproduced both defects below in memory using `convex-test`; no files were edited, and I did not repeat the README’s real-backend measurements.

## 2. Round 4’s blockers, one line each

1. **Fixed badly:** ordinary receiver bugs propagate, but a remembered child-creation bug can be masked by a later `LINK_REFUSED` at [machine.ts:1066](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:1066).
2. **Fixed:** refused isolated branches return their remaining budget in structured error data.
3. **Fixed:** `MAX_LINK_DEPTH` is 4; platform nesting failures propagate rather than becoming ignored outcomes.
4. **Fixed:** the catalog returns guarded builders; `machines.guard` and `machines.internal` are gone, with the documented `_handler` caveat.
5. **Fixed:** matching timer deletion marks the step as writing before guards run.
6. **Fixed:** binary-state comparisons use a separate baseline that callbacks never receive.
7. **Fixed:** validator failures become fixed messages instead of exposing stored values.
8. **Fixed:** the effect’s `next` object is frozen before persistence and link resolution.
9. **Fixed:** all four operator methods require `& InternalCtx`; the delivery reference is internal.
10. **Fixed:** `addCredits` checks both the amount and resulting balance for finiteness.

## 3. New blocking issues in v7

### P1: A later refusal can hide an already-recorded receiver bug

The remembered-failure check at [machine.ts:1063](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:1063) runs only after `run.apply` returns. If a downstream rollback link throws first, execution skips that check, and the catch classifies only the new `LINK_REFUSED`.

I reproduced this through a guarded mutation:

```text
A → B: ignore
B’s effect:
  create child → writes, then throws Error("Child bug")
  catch that error
  create another child → succeeds
B → C: rollback
C refuses because it is final
```

The library remembers the child bug at [machine.ts:736](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:736), but the downstream refusal replaces it at the isolation boundary.

Observed:

```text
Sender result:       done
A’s counter:         1, committed
B’s counter:         0, rolled back
Child writes:        rolled back
History:             ignored, naming C’s refusal
"Child bug":         never reaches the caller
```

This violates both promises: a failed create poisons the step even when caught, and `ignore` does not swallow bugs.

**Fix:** surface remembered create failures before running subsequent links. Ensure a remembered non-refusal failure cannot be replaced by a later `LINK_REFUSED` when delivery classifies the branch.

### P2: `results.inspect` rejects a valid machine’s actual inspection

At [machine.ts:872](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:872), the validator becomes `v.null()` when there are no caller events for existing rows. That is different from having no caller roles.

A valid machine can expose only `CREATE` to its owner, with subsequent transitions driven by the server:

```ts
events: {
  owner: { CREATE: {} },
  server: { FINISH: {} },
}
```

For an authorized owner, `inspect` still returns an object at [machine.ts:841](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:841).

My reproduction returned:

```ts
await thing.inspect(ctx, id);
// { kind: "open", events: [], timers: [] }

thing.results.inspect.kind;
// "null"

validate(thing.results.inspect, inspection);
// false
```

An endpoint declaring `returns: thing.results.inspect` therefore rejects its legitimate result. This affects ordinary “user submits, server processes” machines.

**Fix:** distinguish zero roles from zero caller row events. Preserve the inspection object for authorized roles, using an empty-array validator for `events` when no event names exist.

## 4. The author’s three doubts

**(a) `_handler`: acceptable.** This is an undocumented escape hatch used deliberately by trusted server code. The supported library API no longer hands out the branding customization. Keep the caveat; trying to make application code incapable of bypassing its own conventions is not a useful production requirement.

**(b) Catalog initialization: acceptable.** Make the dependency explicit in endpoint modules, including query-only modules. Importing `functions.ts` as a runtime value initializes the catalog; importing only a type does not. A clear load-time failure is acceptable here, and does not justify replacing generated result validators.

**(c) Failed timers awaiting repair: the right trade.** Keep refusal-only isolation. Swallowing the receiver’s bug would mark the timer’s work complete while leaving dependent state wrong. Convex itself stops scheduled mutations on developer errors, so an observable failed job followed by repair and rearming fits its execution model. [Convex scheduling documentation](https://docs.convex.dev/scheduling/scheduled-functions#error-handling)

## 5. Before production

These are my complete blockers:

1. **Preserve remembered bugs across later refusals**, at [machine.ts:1063](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:1063) and [machine.ts:1066](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:1066). Add the caught-child-error followed by refused rollback-link reproduction as a regression test.
2. **Make the inspection validator match start-only caller roles**, at [machine.ts:872](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:872). Test an authorized inspection containing zero events against the generated validator.

I found no additional production blocker in the example app.

## 6. Non-blocking

1. Document the catalog import needed by a query-only endpoint. Also clarify that `resultsOf` currently consults the catalog only when resolving declared creates, so pre-catalog access does not uniformly throw. [machine.ts:861](/Users/m5-mike/dev/me/convex-native-v7/convex/lib/machine.ts:861)

Nothing needed from you right now. The review is finished.

Next turn, we could add these two regression tests and make the local fixes.