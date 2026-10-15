## 1. Verdict

Yes, I'd use the core: states as a schema union, `decide` shared by `send` and `inspect`, effects returning the next member, and the generated diagram. I would not ship the timer retry subsystem or the request receipts as they stand, and the one hole an agent will actually fall through (deleting a machine's row) isn't closed. It's not as simple as it could be: roughly a third of the runtime (retries, receipts, overlapping groups, `ownership.json`) solves problems that Convex or the rest of the design already solves.

## 2. Top 10 issues

1. **`ctx.db.delete` is the unguarded write.** `convex/lib/machine.ts:517` passes `delete` straight through, `GuardedDb` at `:270` doesn't omit it, and `no-direct-state-writes` doesn't mention it. An agent that deletes a `versions` row mid-build leaves the project `building` forever, the credits never refunded, and a timer that fires into nothing. This is the exact "agent takes the short cut" case the write guard exists for. Fix: treat `delete` on an owned table like `replace` in the type, the runtime guard and the lint rule, and route deletion through a state (as the project already does) or a `machine.destroy(ctx, id)` that cancels timers.
2. **An `at` timer on an optional number field passes every check and crashes at fire time.** `check()` at `:1000` tests `kind === "float64"` only; `v.optional(v.number())` has that kind (verified). `NumberFields` at `:227` uses `-?`, which strips `undefined`, so the type passes too. The lint rule allows optional data inside one member. Result: `scheduler.runAt(undefined)` throws from inside `syncTimers`. Fix: require `isOptional === "required"` at `:1000` and drop the `-?` at `:227`.
3. **Guards' ctx lies.** `GuardFn` at `:165` is typed `GenericQueryCtx`, but `readOnly` at `:537` hands over `{ db, auth }`. A guard calling `ctx.runQuery` or `ctx.storage.getUrl` throws `is not a function`, and because `inspect` runs guards too, that takes a reactive query down with it. Fix: `{ ...ctx, db: reader }` so the type is honest, or type it as `{ db: GenericDatabaseReader<DM>; auth: Auth }`.
4. **An undeclared link is only caught when that path runs.** `LinkSend` at `:159` accepts any event the target receives from this machine, regardless of the transition's `sends`. `Uses<C, "effect", N>` already knows every transition an effect runs in, so `send`'s event type can be narrowed to the union of their `sends`. That turns `UNDECLARED_SEND` at `:737` into a compile error and removes the "tests have to reach it" cost of decision 7.
5. **Timer retries solve a problem Convex mutations don't have.** `deliver` at `:804` re-enters the app's own mutation through `ctx.runMutation` to get a sub-transaction, then backs off 1, 2, 4, 8 seconds. An effect in a mutation that throws does so deterministically on the same data; OCC conflicts and system errors are already retried by Convex. So the backoff retries a bug four times and then marks it stuck, with no operator path (see section 5). Fix: one delivery, no `fire` flag, no `attempt`/`error`/`stuck`. A throw shows up as a failed job in `_scheduled_functions`, which `inspect` can read via `db.system.get(job)`, and `timers:fire` can be re-run from the dashboard with the same args.
6. **Request receipts are redundant.** The Convex client already delivers one mutation call exactly once across reconnects, `expectedState` catches a double click that changed the state, and a second SUCCEEDED from a retried action is refused as `not_accepted`. For that, the library carries `requestId`, `payloadHash`, `hash`, `REQUEST_ID_REUSED`, `NO_HISTORY`, the `by_request` index, the `duplicate` result and a component query per send (`:698`). Delete all of it.
7. **Overlapping groups cost more than they give.** `boxesOf`, `sourcesOf` and `statesOf` in `convex/lib/mermaid.ts:24-39` plus a test exist so a state can be in two groups. Refuse that in `check()` (one line) and the diagram code loses a quarter of its logic.
8. **Machines are found by import, and a miss is silent until production.** `convex/timers.ts:5` must import every timed machine or deliveries throw `UNKNOWN_MACHINE`; `create` has the same rule for every machine on a table (`:857`). Nothing checks this. Fix: `eslint-rules/ownership.ts` already enumerates every `defineMachine` module, so make it fail when `timers.ts` doesn't import one with timers. Also document the TDZ hazard of the `project.ts` / `version.ts` import cycle: touching another machine at module top level (for example `version.manifest`) throws at load.
9. **Links' payloads never reach history.** `:763` drops the payload whenever `by` is set, and `history.payload` is typed on `CallerEvent` only. A room's `GUEST_LEFT { guest }` can't be kept even if the machine asks for it. Either pass link events through the picker, or say in the type that only caller payloads are kept.
10. **Reserved sender names aren't checked.** `events` keys `public` and `server` sit beside machine names, and `by: "timer"` sits beside `"machine:id"`. A machine named `server` or `timer` silently changes meaning. One line in `check()` at `:987` refuses both.

## 3. What to delete or merge

- **Delete `requestId` and everything under it** (issue 6). `expectedState` is the stale-click check; the client's exactly-once delivery is the retry check.
- **Delete timer retries** (issue 5): `TIMER_ATTEMPTS`, `TIMER_BACKOFF_MS`, the `fire` arg, `attempt`, `error`, `stuck`, the `timer_retrying` / `timer_stuck` / `stale_timer` results and the self-`runMutation`. Replace with one delivery and the job's own state.
- **Move timers off the component onto a library-owned row field** (section 4b). `machineStore` becomes history only, and optional. `inspect` then needs no component call.
- **Delete overlapping groups** in `mermaid.ts` (issue 7); `check()` refuses a state in two groups.
- **Delete `ownership.json`, `ownership.ts` and the `lint:ownership` script.** The README says it exists so the rules can find machine tables without types, but `convex/` is linted with types, and the rules already detect a machine table by the union's shape. `schema-check.ts` covers the typeless case and the README already calls it "the one that can't be fooled".
- **Merge `publicEvents` and `serverEvents`** into one `events(...callers)` validator, and don't build a zero-member `v.union()` (`:832`) for a machine with no public events; it accepts nothing and types as `never`, which confuses the endpoint that uses it.

## 4. The three choices

**(a) Links declared and sent, refusal returned.** Keep, with one change. The declaration is what makes the per-state arrows in the diagram and `checkLinks` possible, and that's the product. The duplication only hurts because the call isn't typed against it; issue 4 fixes that, after which the second place is one line that the compiler holds in step. Returned-not-thrown is right: the refusing machine's history records it, and the B5 lobby case shows throwing is worse. The one thing I'd add is that `sent` flattens nested links into the top-level list (`:775`), which loses the tree; keep it flat but add `by`.

**(b) Timers and history in a component.** Change it: split them. History is append-only, unbounded and optional, so a component is the right home. Timers are different: their row is small, it changes exactly when the state changes (leaving or entering a state, or an `at` field moving), so one patch covers both. Once retries go, the "rewrites the row" objection disappears. A library-owned sibling field (`timers: { TIMED_OUT: { dueAt, job } }`) keeps the union clean, keeps the lint rules' "nothing optional beside the union" story, shows the deadline in the dashboard, allows an "overdue" index, and removes two component calls per step and one per `inspect`. The `create` cost is one insert plus one patch, because the job needs the row's ID.

**(c) `expectedState` as the whole state.** Keep. It answers the real question ("is what I clicked on still there?"), it needs no field on the row, and it's typed by the schema so the client can't send a shape that doesn't exist. The documented gap (a round trip back to the same state) is a feature for most buttons. The only cost is arg size, which doesn't matter.

## 5. The weak spots

- **Symbol mark for server events.** Doesn't matter. Deliberate misuse needs `ctx as never`, and the write-guard lint already follows casts; extend `no-direct-state-writes` to flag a cast ctx passed to `.send` and you're done.
- **Guards' ctx typed as a full query ctx.** Matters, and it's issue 3: it crashes `inspect` in a reactive query. Five-minute fix.
- **Retry returns `{ status, from, to }` only.** Moot if you delete `requestId`. If you keep it, it matters for B8: the caller never learns the `created` ID on the retry path, which is exactly when they needed it.
- **Link depth 8 untested.** Doesn't matter much: the behaviour (throw, whole transaction rolls back) is the right one. Write the test anyway; it's ten lines with `room` and `guest` and a mocked effect that sends back.
- **A stuck timer stays.** Matters most of the five. Today a `building` version whose refund throws five times has no deadline, no retry and no path back other than a server event that happens to leave the state. With retries removed, the failed job is visible and re-runnable; with them kept, add `machine.retryTimer(ctx, id, event)`.

## 6. One simpler design

Timers on the row, no retries, no receipts, history optional. The declaration and the typed `send` stay, so the diagram is unchanged.

```ts
// schema: the union as now, plus one library-owned field on a timed table
versions: defineTable({ ..., state: versionState, timers: machineTimers() }), // v.record(event, { dueAt, job })

// the whole step
async function step(ctx, id, event, by) {
  const row = await db.get(id); if (!row) fail("NOT_FOUND");
  const d = await decide(ctx, row, event); if (!d.ok) return refused(d, by);          // as today
  const queue = []; const send = typedSend(d.transition.sends, queue);                   // issue 4
  const data = await effects[d.transition.effect]?.({ ...ctx, db: guarded }, { row, state, event, send });
  const next = d.transition.to ? { kind: d.transition.to, ...data } : { ...state, ...data };
  const timers = await retime(ctx, id, row.timers, state, next);   // cancel the left state's jobs, schedule the entered one's
  await db.patch(id, { state: next, timers });                     // one write, no component
  if (history) await ctx.runMutation(store.history.record, { machine, subject: id, event, from, to, by });
  const sent = []; for (const l of queue) sent.push(await l.target.receive(ctx, l, `${name}:${id}`));
  return { status: "done", from: state.kind, to: next.kind, sent };
}

// the timer mutation: one delivery, no sub-transaction, no attempts
export const fire = internalMutation({
  args: { machine: v.string(), id: v.string(), event: v.string(), dueAt: v.number() },
  handler: async (ctx, a) => {
    const row = await ctx.db.get(a.id);
    if (row?.timers[a.event]?.dueAt !== a.dueAt) return "stale";    // superseded, or the row is gone
    return step(ctx, a.id, { type: a.event }, "timer");             // a throw is a failed job in _scheduled_functions
  },
});

// inspect: decide per caller event, plus row.timers with db.system.get(job).state. No component call.
```

What it gives up: the "nothing but state on the row" purity (one more library-owned field, guarded like `state`), and the backoff for a throwing effect, which in a mutation was never going to help.

Nothing needed from you right now. The review is finished; no files were changed.
