## 1. Verdict, in three sentences

I would not use v3 unchanged in a real Convex app: I reproduced lost updates, broken handling of valid Convex values, and a build notification that moves the wrong version into the project’s current slot. It is not as simple as it could be, because import-driven registration, duplicated link instructions, group precedence and schema-policy tooling introduce separate rules that developers must remember. The “one-to-one diagram” claim currently overstates what the implementation guarantees.

## 2. Top 10 issues, ranked

I changed no files and ignored both scenario directories. All 50 core tests, 98 lint/schema tests, type checks, scoped ESLint checks and diagram/ownership checks passed; the additional reproductions below ran in memory.

### 1. Parallel sends can silently lose a transition’s update

**Location:** [machine.ts:684](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:684), `apply`, and `send` at line 866.

I reproduced this with a stay-put increment effect:

```ts
await Promise.all([
  counter.send(ctx, id, { type: "INC" }),
  counter.send(ctx, id, { type: "INC" }),
]);
// Both return "done". Counter increases from 0 to 1.
```

Both calls read before either writes. Convex transaction conflict handling cannot fix two operations overwriting each other **inside the same transaction**. The `activeSteps` check starts too late and only covers effect execution.

**Fix:** Reject overlapping top-level machine operations on the same mutation context, acquiring that protection before the first `await`. Keep library-controlled link execution sequential. Document sequential `await` as the supported calling pattern.

### 2. `canonical()` does not represent Convex values correctly

**Location:** [machine.ts:459](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:459), `canonical`, plus unconditional hashing at line 694.

I reproduced:

- Different `ArrayBuffer` contents both become `"{}"`.
- `NaN`, infinity and `null` become `"null"`.
- A `bigint` throws.

These are supported [Convex value types](https://docs.convex.dev/database/types). Because every event is hashed, a bigint event fails even without history or `requestId`. Byte-valued state changes can pass `expectedState` incorrectly.

**Fix:** Serialize through Convex’s value encoding, then canonicalize that encoded representation. Only calculate a request fingerprint when needed, and replace the 32-bit FNV hash with a collision-resistant digest.

### 3. The example accepts completion from the wrong version

**Location:** [project.ts:25](/Users/m5-mike/dev/me/convex-native-v3/convex/project.ts:25), received events; `useBuild` at line 98; [version.ts:57](/Users/m5-mike/dev/me/convex-native-v3/convex/version.ts:57), `finish`.

`BUILD_SUCCEEDED` identifies the sending machine type but not its row. The receiver blindly promotes `state.building`.

I created a second version for a building project using the supported `version.create()` API, then reported that second version successful. The project became `ready` with the **first, still-building version** as `current`.

**Fix:** Include `versionId` in both completion events and guard it against `state.building`. Prefer also exposing trustworthy sender identity to receiver guards, rather than requiring every application to reconstruct it in payloads.

### 4. Two machines can own the same state field

**Location:** [machine.ts:611](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:611), registration; `create` at line 854.

Only duplicate names are rejected. Two differently named machines can claim the same `(table, field)`, each with different rules. `create()` then selects the first matching machine from the registry.

I reproduced a second machine declaring `closed` as its initial state, then rejecting its own `create({state: {kind: "closed"}})` because the first machine starts in `open`.

**Fix:** Enforce unique ownership of `(table, field)` as well as unique names. Resolve ownership once during explicit registration, never through a first-match search during creation.

### 5. Receipt retention has unsafe semantics and a concrete pruning bug

**Location:** [history.ts:27](/Users/m5-mike/dev/me/convex-native-v3/convex/machineStore/history.ts:27), `record`; [machine.ts:698](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:698), receipt lookup.

An audit-log limit also determines how long duplicate prevention works. After eviction, an old EDIT request can execute again when the project is ready, creating another version and charging again.

Separately, reducing `keep` does not enforce the new cap. I changed it from 5 to 2 and continued recording: sequences `[10, 9, 3, 2, 1]` remained. Deleting only `seq - keep` strands older rows.

**Fix:** Give receipts a documented retention period independent of history, and persist the original result. Prune history by a cutoff with bounded batches; validate `keep` as a nonnegative integer.

### 6. The diagrams include transitions that execution cannot take

**Location:** [machine.ts:624](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:624), `candidates`; [mermaid.ts:80](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/mermaid.ts:80), rendering.

Execution chooses a state’s own handler, otherwise the first matching group. Rendering draws every group transition.

The overlapping-group test at [machine.test.ts:282](/Users/m5-mike/dev/me/convex-native-v3/convex/machine.test.ts:282) explicitly expects `busy.DELETE` arrows from states whose own DELETE handlers already override that group. Those arrows represent unreachable handlers. Ordered transition lists also lack visible first-match semantics.

**Fix:** Compile an effective per-state transition table once and use it for execution, inspection and diagrams. Display branch order and fallback semantics. Groups should expand into that table, not become apparent compound states.

### 7. A missing import can permanently disable a timer while inspection says it is not stuck

**Location:** [timers.ts:4](/Users/m5-mike/dev/me/convex-native-v3/convex/timers.ts:4); [machine.ts:921](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:921), timer dispatch.

`UNKNOWN_MACHINE` occurs before the retry handler. The scheduled invocation fails, but the component retains its job ID. Inspection defines `stuck` as `!timer.job`, so that dead timer can still appear unstuck.

This is an ordinary missing-import mistake with a misleading operational result.

**Fix:** Supply one explicit machine catalog to the timer handler, diagram generator and ownership checks. Validate catalog completeness against schema-owned fields. Record dispatch failures, and expose a supported recovery operation.

### 8. Links have two definitions, neither of which expresses whether delivery is required

**Location:** [machine.ts:734](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:734), queued sends; delivery at line 770.

`sends` is an allowlist, but the diagram describes it as behavior. Removing `send(project, ...)` from `version.finish` leaves the declaration, diagram and `checkLinks` passing.

Every link also receives the same refusal policy. A lobby notification and an invariant-maintaining build completion are different obligations.

**Fix:** Make links executable transition descriptors containing target machine, event, target/payload resolver and refusal policy. The runtime should perform the send. Default required links to rollback on refusal; make best-effort notifications explicit and visibly different in the diagram.

### 9. The optional-field prohibition mistakes data modelling policy for machine correctness

**Location:** [eslint-rules/README.md](/Users/m5-mike/dev/me/convex-native-v3/eslint-rules/README.md), `no-optional-on-machine-tables`; [schema-check.ts:48](/Users/m5-mike/dev/me/convex-native-v3/eslint-rules/schema-check.ts:48).

An optional nickname or external reference does not weaken the state machine. Yet this policy rejects it, recursively, and requires exceptions in both source linting and schema tests. Meanwhile, a required string with an empty-string sentinel passes.

You have substantial machinery enforcing a heuristic that cannot determine field ownership.

**Fix:** Remove the blanket prohibition. Enforce required, discriminated state fields and exclusive state writes. Leave unrelated optional app fields alone; make any broader modelling advice an opt-in warning.

### 10. Guard context types promise capabilities the runtime removes

**Location:** [machine.ts:165](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:165), `GuardFn`; `readOnly` at line 537.

A guard calling `ctx.runQuery()` or `ctx.storage.getUrl()` type-checks but fails at runtime. This directly undermines the agent-safety goal: an agent following the declared API writes broken code.

**Fix:** Expose an honest `GuardCtx` containing the supported reader and `auth`. Alternatively, implement the full read-only query context. Remove the cast that hides the mismatch.

## 3. What to delete or merge

| Delete or merge | Replace it with |
|---|---|
| `sends` plus imperative effect `send()` | Executable link descriptors with dynamic target/payload resolution. |
| Import-driven registration, regex discovery in `ownership.ts`, and separate hand-maintained diagram imports | One explicit machine catalog consumed by all three. |
| Runtime group lookup and group-specific diagram semantics | Definition-time expansion into effective per-state rules. For this example, a shared DELETE rule is enough. |
| `no-optional-on-machine-tables.js` and the corresponding blanket checks in `schema-check.ts` | A narrow check for valid, required machine state fields. |
| Audit history doubling as request receipts | Separate receipt retention and result storage within the same component. |
| Whole-query-context casts for guards | A small, truthful `GuardCtx`. |

I would also remove `groups` from the public API unless real examples demonstrate substantial repetition. The example uses a two-state group with one state overriding its only transition. That abstraction saves almost nothing.

## 4. Challenge these three choices

### (a) Declared links, imperative sends, and non-rollback refusal: **change**

Keep structural link declarations, but make them execute. A resolver can compute IDs and payloads from the row, event and effect result; dynamic fan-out does not require a second imperative send instruction.

Refusal needs explicit semantics:

- **Required:** refusal throws and rolls back the chain.
- **Best effort:** refusal commits, is returned and is durably observable.

Use required delivery where the application depends on machines agreeing. Use best effort for notifications whose receiver may legitimately have moved on. A universal policy cannot represent both honestly.

### (b) Component storage, registered by import: **keep the component; change registration**

Moving bookkeeping back onto the app row would mix retry activity with application state again. Putting it in app-owned side tables would avoid component calls but introduce installation and schema-management work.

The component boundary has a cost, but component calls from mutations still participate in the transaction; the relevant tradeoff is overhead and packaging, not lost atomicity. [Convex’s guidance](https://docs.convex.dev/understanding/best-practices#use-ctxrunquery-and-ctxrunmutation-sparingly-in-queries-and-mutations) explicitly distinguishes those concerns.

Change the surrounding design:

- Register machines through an explicit catalog.
- Separate the original deadline from the next retry time.
- Provide timer recovery and cleanup.
- Keep a meaningful business deadline in the state when the application needs it, using the existing `at` form.

“Nothing else on the row” should not prohibit business data merely because a timer uses it.

### (c) Whole-state `expectedState`: **keep, with a narrower promise**

It is a value precondition, not a version check. Returning to the same state value is intentionally indistinguishable from never leaving it.

That can be appropriate for stale UI clicks. A revision counter would also reject changes the user may not care about, so I would not add one by default.

Fix the Convex-value comparison first. For operations that must distinguish separate visits to the same state, put an operation or attempt ID in that state. Document explicitly that `expectedState` does not detect round trips or changes to guard dependencies elsewhere.

## 5. Known weak spots: which really matter?

| Weak spot | Judgment |
|---|---|
| **Server-only events use a `Symbol` mark** | **Low priority.** Trusted backend code can already invoke internal mutations. Treat the mark as a misuse check, never authentication. The example’s public endpoints still need ownership checks before production. |
| **Guard ctx claims a full query ctx** | **Fix before adoption.** Ordinary, correctly typed guard code fails. This is an API bug, not a malicious bypass. |
| **Retries return only `{status, from, to}`** | **Matters for real command APIs.** After losing a response, the caller cannot recover created IDs or link outcomes. Persist and replay the original result; fix receipt retention alongside it. |
| **Untested depth limit of 8** | **The missing tests matter; the missing static loop ban does not.** Legitimate machine graphs contain cycles. Test a terminating cycle, a nonterminating cycle, the boundary and full rollback. Depth also does not bound broad fan-out, so add a total-step budget if fan-out is supported generally. |
| **A stuck timer record remains** | **Keeping the record is useful evidence. Missing recovery matters.** Add retry/cancel operations and cleanup for deleted subjects. Deleting the record would merely conceal the failure. |

One further example bug: [project.ts:126](/Users/m5-mike/dev/me/convex-native-v3/convex/project.ts:126) searches only the newest 100 older versions before looking for a ready one. Enough failed versions can make `hasEarlierVersion` falsely report that none exists. Query ready versions directly with an appropriate index, or scan with an explicit bounded continuation strategy.

## 6. One simpler alternative design

Keep schema-owned state and the bookkeeping component. Make definitions inert until registered, flatten shared rules during registration, and replace imperative links with executable descriptors.

Proposed API sketch, not code the current library supports:

```ts
const version = defineMachine({
  name: "version",
  table: "versions",
  initial: "building",
  events: {
    server: { SUCCEEDED: {} },
  },
  states: {
    building: {
      timers: { TIMED_OUT: { after: 20_000 } },
      on: {
        SUCCEEDED: {
          to: "ready",
          effect: finish,
          links: [{
            machine: "project",
            event: "BUILD_SUCCEEDED",
            resolve: ({ id, row }) => [{
              id: row.projectId,
              payload: { versionId: id },
            }],
            refusal: "error",
          }],
        },
        TIMED_OUT: timeoutTransition,
      },
    },
    ready: {}, failed: {}, timedOut: {}, cancelled: {},
  },
});

const catalog = registerMachines(schema, [project, version]);
export const fire = internalMutation({
  args: timerArgs,
  handler: catalog.timer(components.machineStore),
});
```

The runtime executes the descriptors that the diagram draws. Registration checks unique ownership and cross-machine event compatibility. Effects still contain opaque business logic, so the diagram represents declared control flow and delivery obligations, not every possible behavior inside a function.

A useful next pass would turn the reproduced failures into regression tests. Nothing needed from you right now; the review is finished.

