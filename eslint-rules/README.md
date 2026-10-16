# Machines lint rules

Guardrails that keep the schema-first design (the root README) intact when an agent, or a person, is in a hurry. A few mistakes undo it quietly: an optional field next to a machine's union, holding data only some states have; a db write that sets a machine's state without the machine; a delete that skips the machine; and `sendServer` in a public mutation. They all compile and pass a quick test.

```bash
npm run lint             # eslint, then the rules' tests and the schema check
```

| | |
| --- | --- |
| `no-optional-on-machine-tables.js` | No optional or nullable fields next to a machine's state union |
| `no-direct-state-writes.js` | No `ctx.db.insert`, `patch`, `replace` or `delete` that writes a machine's state or skips its machine, and no writes to the library's tables |
| `server-sends-in-internal.js` | `sendServer` and `createServer` only inside an `internalMutation` |
| `require-disable-reason.js` | An `eslint-disable` that turns any of them off must say why |
| `schema-check.ts` | The schema-level version of the first rule, run by `schema-check.test.ts` |

The root `eslint.config.js` turns all four on, with type information for `convex/` and `scripts/`. There's nothing to configure. v3 needed `ownership.json`, generated from the machines, to know which tables they own; v4 finds them the way the library does. With types, the rules read the app's `DataModel` (the nearest `_generated/dataModel.d.ts`): a field named `state` or `<name>State` that holds a union of objects tagged with a string `kind` is a machine's. Without types, a field with that name is taken to be one.

## `no-optional-on-machine-tables`

This one is policy, not correctness, and two of the round-1 reviewers said so (Astra, issue 9; Muse, issue 9): an optional nickname next to a union doesn't break the machine. It stays an error because the mistake it catches is the one agents make first when a state needs more data, and because a disable has to say why, which puts the decision in the diff where someone can see it.

A table holds a machine's states if one of its fields is a `v.union` of `v.object`s that each have `kind: v.literal(...)` (in the code, or by its type when the union is imported), or if the field is named `state` or `<name>State` and the file doesn't show what it is. On such a table it refuses:

```ts
versions: defineTable({
  state: versionState,
  errorMessage: v.optional(v.string()),          // only a failed build has one
  finishedAt: v.union(v.number(), v.null()),     // also v.nullable(...), nullable(...), .optional()
  ...audit,                                      // a spread whose fields are optional
  meta: v.object({ failedAt: v.optional(v.number()) }),   // nested in a plain object
}),
projects: defineTable({ state: v.optional(projectState) }),   // the state itself
deliveries: defineTable({ state: deliveryState, location: v.optional(position) }),   // a live position
```

and, in any state union, a field that's optional in every member, which is the same field moved inside to get past the first check.

What an agent sees:

```
versions.errorMessage is optional, on a table that holds a machine's state (versions.state). If one state has it, put it in that state's member of versionState; if several do, repeat it in each of their members with a shared spread; if every state does, make it a required field here. If it changes every few seconds (a driver's live location), give it a table of its own, keyed by this row's ID: here or in a state, every change rewrites the row the machine and its readers read. Only if it's app data that's optional in every state, keep it and say why: `// eslint-disable-next-line machines/no-optional-on-machine-tables -- <reason>`.
```

It allows optional data inside one state's member (`hint?` on `failed`), a field required in some states and optional in others, a field named `state` that the file shows is something else (`v.string()`), and optional fields on tables no machine holds. It misses "maybe" data that isn't optional (a `""` sentinel, an empty `v.array`, `v.any()`, a `v.record`), which only review catches.

## `no-direct-state-writes`

Refuses a write that sets a machine's state field, and an insert, replace or delete on a machine's table: an insert skips the start transition (and its guards and timers), a replace rewrites the state, and a delete leaves whatever the machine was doing half done (a building version's project stuck in `building`, its refund never paid: Fable's and Muse's issue 1). Writes to `machineTimers` and `machineHistory` are refused by name. It follows the db however it's reached (`ctx.db`, `const { db } = ctx`, `({ db }) =>`, `ctx.db as any`, `const { patch } = ctx.db`, `ctx.db.patch.bind(ctx.db)`, `ctx["db"]["patch"]`), and the value however it's built (shorthand, spreads, conditional spreads, computed keys with a const name, `update.state = ...` and `Object.assign(update, ...)` before the call). With types it also reads an ID's table (`patch(projectId, ...)`, `delete(versionId)`) and the fields of any typed value, spread or parameter.

```
This patch writes `state`, a machine's state on projects. Only its machine changes it: send it an event, `<machine>.send(ctx, id, event)`. If no event does what you need, add a transition to the machine.

versions rows hold a machine's state (state), and deleting one skips the machine: a pending timer, a refund or a link never happens. Send it to its deleted state, or use `<machine>.remove(ctx, id)`, which cancels its timers and records it.
```

It's off for `convex/lib/machine.ts` (the library writes the state), and for the tests, `types.check.ts` and the fixtures, which write it on purpose to prove the guards refuse it. Machine modules aren't exempt.

Without types it can't tell a delete's table, or a replace whose value it can't see, so it misses those (convex/ is linted with types, which see both). With or without, it misses a key only known at runtime, spread arguments, a helper that wraps the db, and writes in another function through `ctx.runMutation`. The compile-time types and the runtime guard (`STATE_WRITE_OUTSIDE_MACHINE`) still cover the app's mutations. The rule's value on top of them is the cast: when the types refuse a write, an agent's next move is often `ctx.db as any`, and this catches that before a test does.

## `server-sends-in-internal`

`sendServer` and `createServer` skip a machine's role checks, and they're the only way to send its `server` events (the pipeline's SUCCEEDED). So they belong in an `internalMutation`'s handler, which clients can't call. The rule refuses them anywhere else: in a public mutation, or in a helper either kind could call. This is a check against a mistake, not security: what keeps a client from sending server events is that internal functions can't be called from a client. A helper that's only ever called from internal code says so with a disable and its reason.

## The escape hatch

```ts
// eslint-disable-next-line machines/no-optional-on-machine-tables -- the kid's own label, the same in every state
nickname: v.optional(v.string()),
```

`require-disable-reason` refuses a disable that turns off a machines rule without `-- <reason>`, and a bare `eslint-disable` with no rule names (it turns these off too) without one. A disable that names only other rules is left alone.

## ESLint or the schema check

`schema-check.ts` does the first rule's job on the schema object instead of the code: it walks the validators Convex checks every row against.

| | Lint rule | Schema check |
| --- | --- | --- |
| Sees | The code, as far as the file (and types) show it | The real validators, after every helper, spread and import |
| Points at | The line, in the editor and in `eslint` output | A path (`versions.errorMessage`), in a test failure |
| Escape hatch | `eslint-disable-next-line ... -- <reason>`, next to the field | An entry in `allowed`, with its reason, in the test |
| Covers writes | `no-direct-state-writes` | No: a schema has no writes |

Keep both: the schema check is small and can't be fooled, and the rule speaks at the line while an agent is editing, with a message that says where the data goes.

## Tests

`npm run lint` runs them (`vitest.config.ts`, in Node): RuleTester cases for each rule, with the mistakes an agent makes and code that must pass, syntax-only and with types (`fixture/`, which has its own `_generated/dataModel.d.ts`); the escape hatch end to end; and the schema check on the app's schema, the fixtures' and the same mistakes. 114 in all.
