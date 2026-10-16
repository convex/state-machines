# Round 5: v7

Checked: `npm run check` passes on the repo (103 tests, 111 lint tests, diagrams current). Four probes ran from a copy in /tmp, since deleted. No file in the repo changed.

## 1. Verdict

All ten of round 4's blockers are fixed, cleanly, each with the reproduction as a test. I would use it in a real app now, with one README correction first: the "brand is closed" claim overstates what Convex lets a library close, and the probe below shows a public mutation forging a link event and firing a timer early through the delivery mutation. It is as simple as this feature set allows; the budget handoff across the sub-transaction is the one intricate piece left, and it is now honest.

## 2. Round 4's blockers

1. **`ignore` isolates refusals only.** Fixed. `convex/lib/machine.ts:803-807` rethrows anything but `LINK_REFUSED` by code; `hop` is above the branch at `:795`, so the sender's own limits fail its step.
2. **Budget returns from refused branches.** Fixed. `:1063-1066` rethrows `LINK_REFUSED` with `shared.budget` in its data, and the caught-create case is thrown inside the delivery so it carries one too.
3. **`LINK_DEPTH` is 4.** Fixed. `:429`, with the local-backend check written up in README decision 3.
4. **The brand can't be borrowed.** Fixed as specified: `defineMachines` takes the raw builders (`:975-978`) and the `input` customization is module-private (`:1021-1030`). The README's claim that this also closes the forged link is false; see section 3.
5. **Timer deletion is the first write.** Fixed. `:1058` sets `shared.wrote` before the delete; `catchesDelivery` test covers it.
6. **Binary state can't lose an update.** Fixed. `:887` keeps a snapshot no callback gets; `:900` compares against it.
7. **Validation errors carry no values.** Fixed. `checked` at `:621-628` swallows the validator's message; `:682-683` give fixed sentences.
8. **`next` frozen once.** Fixed. `:751`, and the same object flows to patch, compare, links and history.
9. **Operator functions typed `& InternalCtx`.** Fixed. `:1047`, `:1073`, `:1086`, `:1094`; `DeliveryRef` is `"internal"` at `:556`, with type probes.
10. **`addCredits` refuses non-finite.** Fixed. `convex/projects.ts:73-75` checks both the amount and the resulting balance.

## 3. New blocking issues in v7

None that would stop me shipping. One new finding that contradicts the README and needs a decision:

**The delivery mutation is reachable from any public mutation through `ctx.runMutation`.** README:133 says the brand closure "closes Fable's forged link too, as `deliveryArgs.link` is now internal code's alone." It isn't. `internal` in Convex means clients can't call it; every server function can, and the app's guarded `mutation` builder leaves `runMutation` on the handler's ctx (it strips it from effects only). Two probes, each a public mutation built with the app's `mutation` from `convex/functions.ts`, run as an unrelated identity against a project building v1:

```ts
// forges BUILD_SUCCEEDED to the project "from" v1
await ctx.runMutation(internal.machines.deliver, {
  machine: "project", id: projectId, event: "BUILD_SUCCEEDED",
  link: { machine: "version", id: versionId, depth: 0, budget: 100 },
});
// → { status: "done" }; project { kind: "ready", current: v1 }; v1 still { kind: "building" }

// fires v1's TIMED_OUT now: machineTimers is readable, so dueAt is known
const timer = await ctx.db.query("machineTimers").withIndex("by_subject", q => q.eq("subject", versionId).eq("machine", "version").eq("event", "TIMED_OUT")).first();
await ctx.runMutation(internal.machines.deliver, { machine: "version", id: versionId, event: "TIMED_OUT", dueAt: timer.dueAt });
// → { status: "done" }; v1 timedOut, refunded 9, project failed, credits 31 → 40, while the pipeline is still building
```

Why I don't rate it blocking: the attacker is the app's own code, and the same code could equally call `internal.projects.report` or any internal mutation. The brand was never a boundary against app code in Convex and can't be one without a shared secret, which a fresh isolate per nested call makes impractical. It is a guard against accidents, and nobody writes the two calls above by accident. What must change is the sentence at README:133 and the framing at README:71. The cheap closure, if you want one, is the lint rule Fable offered in round 4: refuse `machines.deliver` and `internal.machines.deliver` outside `convex/machines.ts`.

## 4. The author's three doubts

**(a) `_handler`.** Acceptable. Probe 3 confirmed it works from a public mutation, as the README says. It is the same class as the finding above: deliberate, undocumented-API-shaped, and only app code can do it. The honest README framing covers both: the brand stops mistakes, not the app's own code. If you add the lint rule above, add `_handler` member access outside test files to it; that's the whole closure Convex permits.

**(b) The import-order dependency.** Acceptable. Probe 4, a query-only module importing `./project` and `_generated/server` but neither `functions.ts` nor `machines.ts`, throws at module evaluation: "project isn't in a catalog: add it to defineMachines (convex/machines.ts)." In production that is a push failure, since Convex evaluates each module to list its exports, so it can't reach runtime. Mutation files can't miss it: the lint rule forces them through `functions.ts`. One change: the message at `convex/lib/machine.ts:594` is wrong for this case, since the machine *is* in the catalog; say "add it to defineMachines, or import convex/machines from this file so the catalog loads."

**(c) Timers under refusal-only `ignore`.** Right trade, and not close. A timer is the sender with the weakest retry story, which is the argument for isolating; but compare the two wedges. Fail the step: the version stays `building` past its deadline, `overdueTimers` shows a failed job, the fix deploys, `rearmTimer` runs the whole step (refund and link) once. Isolate everything: the version is `timedOut` and refunded, the project is `building` forever with no event that can move it, since BUILD_FAILED comes only from a link that already ran; recovery is a raw data edit. Keep it. The missing piece is push alerting: nothing calls `overdueTimers` unless an operator remembers to. A cron that calls it and logs or throws when any `jobState` is `failed` is five lines in the app.

## 5. Before production

Nothing blocks. Two corrections I'd make before the tag, neither code:

1. **README:133 and README:71.** Drop "closes Fable's forged link"; say the brand and the internal delivery stop accidental misuse from public code, and that app code reaching for `runMutation(internal.machines.deliver)` or `_handler` is deliberate and unguarded.
2. **`convex/lib/machine.ts:594`.** Add the import hint to the catalog error, per 4(b).

## 6. Non-blocking

1. **A lint rule for the two deliberate holes:** `machines.deliver` and `internal.machines.deliver` referenced outside `convex/machines.ts`, and `._handler` outside tests. Same cost as round 4's "cheap version", and it makes the README's weaker claim fully true.
2. **A cron over `overdueTimers`** in the example app, so a failed timer is seen without an operator asking. With 4(c), this is the operational half of the trade.
3. **Validate `link.depth` and `link.budget` on arrival** at `:1049`, clamping to `[0, MAX_LINK_DEPTH]` and `[0, LINK_BUDGET]`. One line, and it makes a forged or buggy caller unable to lift the limits.

Nothing needed from you right now. The review is finished; no files were edited.
