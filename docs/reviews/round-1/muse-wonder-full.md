## 1. Verdict, in three sentences

No, I would not use this in a real Convex app yet, because the timer failure paths, idempotency, authorization, and write-guard holes are exactly where production state machines cause damage. It is not close to as simple as it could be: at roughly 1,057 lines plus a component, Mermaid, manifests, generated ownership, type-level mirrors, and 98 lint-rule tests, it has become a framework around what could be a small transition executor. I would strip it back to schema unions, one transition table with inline code, two ordinary Convex tables for timers/history, and generated diagrams from the transition keys and destinations.

## 2. Top 10 issues, ranked

1. **The write guard lets app and effect code delete machine rows outright.**  
   [machine.ts:517](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:517) binds the raw `db.delete`, and [GuardedDb](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:270) only overrides `insert`, `patch`, and `replace`. `ctx.db.delete("versions", id)` bypasses timers, refunds, links, and final states, and orphans component history/timers. Override both delete signatures, resolve the row’s table, and refuse deletes for owned tables; add `deleteProject`/`deleteVersion` cases to [writes.fixture.ts](/Users/m5-mike/dev/me/convex-native-v3/convex/fixtures/writes.fixture.ts:17).

2. **`public` means “callable,” but the library provides no authorization step.**  
   [Rules](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:57) have no machine-level authorize hook, and [send](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:354) cannot require one. An agent copying [projects.send](/Users/m5-mike/dev/me/convex-native-v3/convex/projects.ts:23) creates an endpoint where anyone who learns an ID can try `EDIT` or `DELETE`; adding owner checks means inventing a guard for every transition, and forgetting one is silent. Require `authorize(ctx, { row, event, caller })` whenever `events.public` exists, run it in `decide` before transition guards, and make apps explicitly pass `allowAnyone` if that is really intended.

3. **`send`/`receive` do no runtime validation of the ID, event payload, or stored state.**  
   [apply](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:691) uses single-argument `db.get(id)`, so an ID from the wrong table is fetched and then `row[field]` is `undefined`; [decide](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:647) crashes on `state.kind` instead of returning the promised refusal. [send](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:866) checks only `event.type`; malformed webhook/event objects reach guards and effects unless a particular endpoint happened to use the generated validator. Use `db.normalizeId(table, id)`, validate events against the validators already constructed in [validator](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:832), and check that the stored state is one of the schema members before deciding.

4. **Timer delivery can become a zombie pending timer, and every failure is treated as the same retryable effect failure.**  
   [timer](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:921) throws `UNKNOWN_MACHINE` before [deliver](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:804), so a missing import in [timers.ts](/Users/m5-mike/dev/me/convex-native-v3/convex/timers.ts:5) leaves a timer row pointing at a completed/failed scheduled job forever; [inspect](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:897) still reports `stuck: false` because `stuck` is derived from `!timer.job`. Inside `deliver`, anything thrown by the fire sub-transaction consumes one of five attempts over 1/2/4/8 seconds, whether it is a permanent validator bug or a longer outage. Give timers an explicit `status: "pending" | "retrying" | "stuck"`, wrap machine lookup and delivery in one failure path that records terminal failures, include a generation/job token in `timerArgs`, and expose `listStuck`/`rearm` operations instead of leaving a dead record discoverable only through `inspect`.

5. **Idempotency is coupled to trimmed audit history and a 32-bit hash.**  
   [record](/Users/m5-mike/dev/me/convex-native-v3/convex/machineStore/history.ts:37) deletes old rows when `keep` is exceeded, and the deleted row is the receipt; after that, the same `requestId` at [apply:698](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:698) runs the effect again. Reuse detection uses 32-bit FNV-1a in [hash](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:472), so a different payload can collide and be silently reported as `duplicate`. Separate receipts from audit history, store the complete first `SendResult`, give receipts their own retention, and use SHA-256 or store the canonical event for comparison.

6. **A shared effect can return data for the wrong destination, and the library discovers this only when Convex rejects the patch.**  
   [Returns](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:138) is a union of possible destination shapes; TypeScript cannot correlate it with the runtime `to`. [apply:752](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:752) patches whatever shape came back under `{ kind: to }`, so the first useful check is Convex’s schema validator during the transaction—and if that step came from a timer, it burns retries and becomes stuck. Validate the returned fields against the destination member already parsed from the schema, or make effects return the full tagged member `{ kind, ...data }` and check `kind === transition.to` before timers, history, or links.

7. **Group transitions do not behave like the generated diagram says they do.**  
   [candidates](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:624) returns a state’s own list **or** the first matching group’s list, never both. If the state-specific transition’s guards fail, the group fallback is not tried; if a state is in two groups handling the same event, the second group is ignored. Yet [stateDiagram](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/mermaid.ts:64) draws the group edge as a composite-state transition, including for states that override it. Either concatenate own candidates followed by group candidates in deterministic order and test guard fall-through, or delete groups entirely as proposed below.

8. **Named strings for guards and effects create most of the library’s type machinery without closing the important holes.**  
   A transition is written as strings in [Rules](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:41), then redeclared as functions in [Implementation](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:174), with [Uses](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:116) and [Validate](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:249) reconstructing the relationship at the type level. Despite this, wrong destination data (issue 6), declared-but-never-sent links, and wrong runtime link targets survive until execution. Inline `can` and `do` functions on transitions, use event names on diagram edges, and delete the guard/effect registries and most of lines 99–264.

9. **The three-layer write-protection stack is disproportionate and still incomplete.**  
   The same rule is implemented as types in [GuardedDb](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:270), runtime wrapping in [guardDb](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:502), two ESLint rules, a generated `ownership.json`, and a separate schema check. [eslint-rules/README.md:104](/Users/m5-mike/dev/me/convex-native-v3/eslint-rules/README.md:104) even recommends keeping the duplicate schema mechanisms. Keep the runtime/type guard and the roughly 80-line schema check as a normal test; delete the custom ESLint rules and generated ownership file.

10. **The component is poor Convex fit for an in-repo library and makes every step pay sub-transaction overhead.**  
    [machine.ts:37](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:37) hard-imports this app’s generated component API, so the “library” only works with that exact local `machineStore` layout. A step may call [receipt](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:700), [timer sync](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:680), and [history record](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:759) as component calls; timer sync reads up to 100 rows in [timers.sync](/Users/m5-mike/dev/me/convex-native-v3/convex/machineStore/timers.ts:33), and history reads the latest row to compute `seq` in [history.record](/Users/m5-mike/dev/me/convex-native-v3/convex/machineStore/history.ts:31). Replace the component with two exported app-schema tables and direct `ctx.db` operations in the caller’s existing transaction.

## 3. What to delete or merge

- **Delete `groups`.** In [project.ts](/Users/m5-mike/dev/me/convex-native-v3/convex/project.ts:35), the example saves one repeated `DELETE` line and buys override rules, `GroupsOf`, special candidate lookup, manifest handling, and diagram-box exceptions. Write the transition on `ready` and `editing` explicitly, sharing the effect function.
- **Delete `linkedDiagram` and keep only `stateDiagram`.** [linkedDiagram](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/mermaid.ts:95) repeats state topology with unlabelled edges and sends links to an entire machine subgraph; the per-machine diagrams already label `sends`/`creates`.
- **Delete the dual `defineMachine(rules, implementation)` structure.** Replace it with one object whose transitions contain `to`, optional `can`, and `do`; this replaces `guards`, `effects`, `GuardNames`, `EffectNames`, `Uses`, and the public mutable `implementation`.
- **Delete custom ESLint rules and `ownership.json`.** Replace them with the runtime guarded DB, TypeScript checks, and `schema-check.ts` moved beside the Convex tests.
- **Delete `machineStore` as a component.** Replace it with `machineTimers` and `machineHistory` tables exported as a schema fragment, so deletion, retention, dashboards, queries, and indexes are ordinary app concerns.
- **Merge the three label systems.** State labels, group labels, and transition labels currently appear in [Rules](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:57); keep only an optional label on events for button text and derive state labels from `kind`.
- **Delete `serverEvents`.** Keep `publicEvents`; internal endpoints should declare the narrow event union they actually accept from the exported event validators, rather than receiving a public-plus-server grab bag.
- **Replace manual machine lists with one central module.** [timers.ts](/Users/m5-mike/dev/me/convex-native-v3/convex/timers.ts:5) and [scripts/diagrams.ts](/Users/m5-mike/dev/me/convex-native-v3/scripts/diagrams.ts:10) each remember imports separately; both should import one `allMachines` array, preferably passed explicitly to `machinesFor` instead of registered by side effect.

## 4. Challenge these three choices

### (a) Declared links plus `send` in effects, with refusal returned — **change it**

The declaration and the call are two sources of truth, but only the call is executably true; a declared link that is never sent produces a false diagram, and an undeclared one is found only if that code path is tested. Make `sends` an exact runtime contract for the transition—each declared machine/event must be queued at least once, and nothing else may be queued—or delete the declaration and stop claiming the linked diagram is one-to-one. Refusal must also be opt-in per link: `onRefused: "rollback"` should be the default, with `onRefused: "record"` permitted only where disagreement is an intended outcome, because a version becoming `ready` while its project rejects `BUILD_SUCCEEDED` is an invariant failure, not notification loss.

### (b) Component timers/history instead of app rows — **remove the component, do not put this on the row**

The row is the wrong place for retry counters and job IDs, but that does not imply a component. Two app tables, `_machineTimers(machine, subject, event, ...)` and `_machineHistory(machine, subject, ...)`, give one-transaction writes, ordinary reactive queries next to the row, visible `dueAt` in the dashboard and `inspect`, and straightforward cleanup when the app deletes a subject. The component currently buys namespace isolation at the cost of generated-API coupling, sub-transactions, and a second schema world.

### (c) `expectedState` compares the whole state — **remove and replace it**

Whole-state equality is both too strict and too loose: a harmless stay-put update such as a heartbeat note makes a valid command `stale`, while an ABA round trip back to identical state data is accepted as if nothing happened. Replace it with two explicit options: `expectedKind` for “only do this while Building,” and `expectedSeq` using the machine’s monotonic history/step sequence for commands that genuinely require no intervening step. Clients should not have to serialize the whole internal state union—including version IDs and deadline fields—back to the server merely to express a stale-click check.

## 5. Known weak spots; which really matter

- **Server-event `Symbol` mark: minor as security, significant as false confidence.** Convex already prevents clients from calling internal functions directly; the valuable check is that public endpoints use `publicEvents` validators, not a forgeable `Symbol.for("convex-machines.server")` at [machine.ts:291](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:291). Keep the compile-time distinction if it is cheap, delete the security language and runtime ceremony, and rely on function visibility plus narrow validators.
- **Guard ctx typed as a full query ctx: really matters.** [readOnly](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:537) constructs only `{ db, auth }` and casts it to `GenericQueryCtx`, so a shared helper using `ctx.storage`, `ctx.runQuery`, or other typed query-ctx members compiles and then crashes inside `inspect` or `send`. Export an honest `GuardCtx = { db: DatabaseReader; auth }` and change helpers like those in [project.ts](/Users/m5-mike/dev/me/convex-native-v3/convex/project.ts:121) to use it.
- **`requestId` duplicates returning only `{status, from, to}`: really matters.** A retried `CREATE` cannot recover the created version ID from [SendResult](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:314), and a client cannot distinguish “the original completed with these links” from a bare state change. Receipts must store and return the original `created` and `sent` results.
- **Depth limit 8 with no link-loop coverage: matters.** [MAX_LINK_DEPTH](/Users/m5-mike/dev/me/convex-native-v3/convex/lib/machine.ts:433) bounds only chain depth, so breadth can still explode combinatorially and fail with Convex transaction limits, while a legitimate nine-machine chain is rejected by an arbitrary constant. Add visited `(machine, id, event)` cycle detection, a total deliveries budget, and tests for self-links, A→B→A cycles, repeated IDs, and fan-out.
- **Stuck timer record remains: really matters.** The record is not merely untidy; there is no supported way to find all stuck timers, alert on them, or rearm one, and several paths leave `stuck: false` as shown in issue 4. Add an explicit status plus indexed dead-letter query and rearm/clear functions, and define retention when a subject row is deleted.

## 6. One alternative design that would be simpler overall

Keep schema unions and generated state diagrams, but make each transition a single inline value and move timers/history into two ordinary tables:

```ts
export const machineTables = {
  _timers: defineTable(timerFields).index("by_subject", ["machine", "subject"]),
  _history: defineTable(historyFields).index("by_subject", ["machine", "subject", "seq"]),
};

type Tx<S, E> = {
  to: S["kind"];
  from?: "public" | "internal";
  can?(ctx: ReadCtx, row: any, state: S, event: E): Promise<true | string>;
  do(ctx: AppCtx, row: any, state: S, event: E): Promise<S | { state: S; links?: Link[] }>;
};

function machine(name: string, table: string, states: Record<string, any>) {
  async function send(ctx: any, id: string, event: any, opts: Opts = {}) {
    const row = await getRow(ctx, table, id);
    if (opts.expectedKind && row.state.kind !== opts.expectedKind) return { status: "stale" };
    const tx: Tx<any, any> = states[row.state.kind]?.on?.[event.type];
    if (!tx) return rejected(row.state.kind, event.type);
    const why = tx.can ? await tx.can(readCtx(ctx), row, row.state, event) : true;
    if (why !== true) return { status: "rejected", reasons: [why] };
    const out = await tx.do(ctx, row, row.state, event);
    const state = "kind" in out ? out : out.state;
    if (state.kind !== tx.to) throw badEffect(name, tx.to, state.kind);
    await ctx.db.patch(table, id, { state });
    await syncTimers(ctx, name, id, row.state, state, states);
    const receipt = await record(ctx, name, id, event, row.state, state, opts);
    for (const link of "kind" in out ? [] : out.links ?? []) await deliverRequired(ctx, link);
    return { status: "done", from: row.state.kind, to: state.kind, receipt };
  }
  return { name, table, states, send, create, inspectSend: dryRunCan };
}

export const version = machine("version", "versions", {
  building: {
    timers: { TIMED_OUT: 20_000 },
    on: {
      SUCCEEDED: { to: "ready", from: "internal", do: finishVersion },
      FAILED: { to: "failed", from: "internal", do: refundFailure },
      TIMED_OUT: { to: "timedOut", do: refundTimeout },
    },
  },
  ready: {}, failed: {}, timedOut: {}, cancelled: {},
});
```

Nothing needed from you right now; this review is finished.
