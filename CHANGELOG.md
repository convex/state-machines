# Changelog

## 0.1.1

- `notMachines` in `defineMachines`: state fields that aren't machines yet,
  as `"table.field"`. The catalog loads without a machine on them, and the
  app writes them, types and runtime, until a machine takes one.
- The lint rules take the same list, `machines.recommended({ notMachines })`.
  `no-optional-on-machine-tables` counts a field as a machine's only when
  it's named `state` or `<name>State`, as the runtime does.

## 0.1.0

- First release: state machines on your own tables, timers on the row, and
  history in the `stateMachines` component.
