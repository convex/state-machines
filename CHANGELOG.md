# Changelog

## 0.1.3

- Breaking: `machines.failedTimers` takes `{ paginationOpts }` and returns a
  page, `{ page, isDone, continueCursor }`, as `history` does. Before, it took
  `{ limit }`, returned an array, and threw on Convex's read limits in an app
  with more scheduled functions than one function may read. A page stops
  before those limits with `isDone` false, so call it with `continueCursor`
  until `isDone` is true. The functions that wrap it take
  `args: { paginationOpts: paginationOptsValidator }`.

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
