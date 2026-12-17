# Changelog

## 0.2.1

The README now links to the docs, playground and examples, with a picture of orders moving through a machine. No code changes (#34).

## 0.2.0

Timers are now a deadline field in the row's state, delivered by one loop on the component's own Batch Worker, and machine definitions are checked more strictly. Apps with timers need a migration: see the upgrade steps below (#32).

- A machine now fails to load if it relies on an inherited JavaScript
  method for a missing rule or implementation, lists the same creation
  twice in a step, or sends an event the receiver takes only at start.
- A timer that stays in its state needs an effect to move its deadline
  unless it has `after`. The definition check now catches a missing effect.
- The worker, `listFailingTimers` and `retryFailingTimers` include failures
  beyond the first 1,000, even when earlier failures belong to other timers.
  Each worker run clears up to 25 stale failures alongside due timers.
  Direct callers of the component's `failingTimers` pass `paginationOpts`
  and receive a page. The catalog's API stays the same.
- A timer whose deadline is below zero, or `-0`, fires at once. Before, the
  loop never found it, so it was never delivered.
- `defineMachine` refuses two timers in one state that share an `at` field.
  Before, one fired at the other's time and the other never fired.
- The `./test` helpers: `advanceTime` jumps from one due timer to the next, so
  a day-long wait finishes at once, and runs a whole chain of immediate jobs.
  `listHistoryOf` returns every entry, not the first 1000.
- A `ctx.db` wrapper (triggers, row-level security) layered over the
  catalog's builders now makes `create`, `tryCreate`, `send`, `trySend`,
  `purge` and `deliverEvent` throw `WRAPPED_DB` before writing. Before, the
  step failed partway, and a handler that caught the error committed the
  effect's writes. Wrap the builders you pass to `defineMachines` instead.
- `defineMachines` refuses machines on one table whose start events declare
  different payloads. Every `create` of such a row failed, or any create
  that sent the extra field.
- `defineMachine` refuses `timers` on `states.start`, which were never armed.
- A `state` or `<name>State` field whose `kind` is typed `v.string()` is a
  plain field to the types, as it already was at runtime.
- `creates` can target a table that several machines share. Naming one of
  them is enough, as one `create` starts them all. Before, the catalog failed
  to load, saying the creator never sends the others their start event.
- The lint rules report more of what they already refuse: a destructured
  delivery or `_handler`, a state written through a reassigned variable or a
  `Record` spread beside other keys, and a quoted, self-naming or
  `/* eslint */` disable with no reason.
- With types, the rules find the data model on Windows, and when codegen
  writes `dataModel.ts`.
- A timer is a deadline field in its state: `{ at: "startBy" }`, which the
  effect writes, or `{ at: "startBy", after: ms }`, which the library sets on
  entering the state. Each needs an index on `["state.kind", "state.startBy"]`,
  and the catalog says which line to add when one is missing.
- One loop delivers them, on a Batch Worker the `stateMachines` component
  carries as its own child (`stateMachines/batchWorker`), so the component is
  still the one thing an app installs. It calls the app's `findDueTimers` and
  `deliverDueTimers`. A timer fires at or after its deadline, never before, and once. With nothing due the loop sleeps until the next deadline,
  and with no deadline anywhere nothing is scheduled.
- The component takes an optional `TIMERS_LOG_LEVEL` env var, passed to the
  loop's Batch Worker as its `LOG_LEVEL`:
  `app.use(stateMachines, { env: { TIMERS_LOG_LEVEL: "DEBUG" } })`.
- A timer whose step throws is recorded with its error and retried after 1
  minute, then 5, 25 and 125, then every 6 hours, without holding up other
  rows. 50 failing rows on one timer in one state pause it until
  `retryFailingTimers`. `listFailingTimers` lists them.
- `wakeTimerLoop`: for code that writes deadlines itself (a migration, an
  import, a seed), so the loop sees them.
- `machines.defineFunctions()` registers the catalog's functions, for
  convex/machines.ts to export in one line: `deliverEvent`, `findDueTimers`,
  `deliverDueTimers`, `listFailingTimers`, `retryFailingTimers`,
  `wakeTimerLoop` and `pruneHistory`. The catalog takes their references as
  `functions: internal.machines`. `deliverEventArgs` is exported for an app
  that wraps `deliverEvent`.
- `machines.defineViewer(checks).defineFunctions()` registers the viewer's
  six functions: `getOverview`, `countRowsByState`, `listRows`, `findRow`,
  `sendEvent` and `createRow`.
- The catalog's `mutation`, `internalMutation` and `internalQuery` options
  default to Convex's generic builders. An app passes its own only when it has
  wrapped them.
- `machineTimers`, the `stateTimers` field, `armTimers`, `rearmTimer` and
  `failedTimers` are gone. `listFailingTimers` and `retryFailingTimers` take
  the operator's place, and a migration writes the deadline and calls
  `wakeTimerLoop`.
- The test entry point's `register` also registers the component's Batch
  Worker, and it adds `leapTime`, `runLoopOnce` and `listWorkerJobs`.
- `examples/tea` is the walkthrough: a tea order with three timers.

Upgrading any app, these names from the previous version change:
`machine.history` is `listHistory`, `stateDiagram` is `drawStateDiagram`,
`linkedDiagram` is `drawLinkedDiagram`, `duration` is `formatDuration`,
`deliveryArgs` is `deliverEventArgs`, and the catalog's `deliver` handler is
`deliverEvent`. In the test entry point, `historyOf` is `listHistoryOf`,
`advance` is `advanceTime`, `throughInternal` is `runAsInternal` and
`asInternal` is `getInternalCtx`.

Upgrading an app with timers:

1. Wire the loop: the catalog's `functions: internal.machines` and
   `component`, and the one line that exports `machines.defineFunctions()`
   (the README's step 3). The `stateMachines` component in
   `convex.config.ts` brings the loop's Batch Worker with it: nothing else to
   install. Jobs already scheduled call `machines:deliver`, so keep that name
   registered too until they have run, on a line of its own:
   `export const { deliverEvent: deliver } = machines.defineFunctions();`
2. While still on the previous version, add each timer's deadline field to
   its state as optional, with its index, and backfill it. Use a raw
   `internalMutation` from `_generated/server`: for each row in a timed state,
   set `state.<at>` to the `dueAt` of the matching `stateTimers` entry (by
   event). For an `after` timer with no entry, choose now, or now + `after`.
3. Upgrade, write each timer as `{ at }` or `{ at, after }`, and make the fields
   required. Convex refuses the deploy if a row lacks one, so run the
   backfill again just before. A row in a timed state without its deadline
   fails on any step, and the loop never finds it.
4. After that deploy, run `npx convex run machines:wakeTimerLoop` once.
5. `stateTimers` is an ordinary field from then on: unset it in a
   migration, then drop it from the schema.

Jobs scheduled before the upgrade still run `deliver({ machine, id, event,
dueAt })`, which step 1 keeps registered. Each delivers if the row's state has that timer and holds that
exact deadline, and is skipped otherwise. With the loop running too, exactly
one of the two delivers.

## 0.1.2

- A table with an optional field and no state field is a plain table to
  the types again: the guarded `ctx.db` takes its `insert`, `replace` and
  `delete`, rather than refusing them as a machine's rows.

## 0.1.1

- `notMachines` in `defineMachines`: state fields that aren't machines yet,
  as `"table.field"`. The catalog loads without a machine on them, and the
  app writes them, types and runtime, until a machine takes one.
- The lint rules take the same list, `machines.recommended({ notMachines })`.
  `no-optional-on-machine-tables` counts a field as a machine's only when
  it's named `state` or `<name>State`, as the runtime does.
- `create` refuses a machine's state or timers in its fields, even past the
  types, rather than overwriting them. Any other field it keeps, so a
  `notMachines` field on a machine's own table comes in through a cast.

## 0.1.0

- First release: state machines on your own tables, timers on the row, and
  history in the `stateMachines` component.
