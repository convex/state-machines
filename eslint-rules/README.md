# Machines lint rules

Guardrails that keep the schema-first design (the root README) intact when an agent, or a person, is in a hurry. Two mistakes undo it quietly: an optional field next to a machine's union, holding data only some states have, and a db write that sets a machine's state without the machine. Both compile, both pass a quick test, and both turn the union back into loose fields.

```bash
npm run lint             # ownership.json current? then eslint, then the rules' tests and the schema check
npm run lint:ownership   # rewrite ownership.json after adding or changing a machine
```

| | |
| --- | --- |
| `no-optional-on-machine-tables.js` | No optional or nullable fields next to a machine's state union |
| `no-direct-state-writes.js` | No `ctx.db.insert`, `patch` or `replace` that writes a machine's state |
| `require-disable-reason.js` | An `eslint-disable` that turns either off must say why |
| `ownership.ts`, `ownership.json` | Which table and fields each machine owns, generated from the machines |
| `schema-check.ts` | The schema-level version of the first rule, run by `schema-check.test.ts` |

The root `eslint.config.js` turns all three on, with type information for `convex/` and `scripts/`.

## `no-optional-on-machine-tables`

A table holds a machine's states if `ownership.json` says so, or if one of its fields is a `v.union` of `v.object`s that each have `kind: v.literal(...)`. On such a table it refuses:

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

and, in any state union, a field that's optional in every member, which is the same field moved inside to get past the first check:

```ts
export const versionState = v.union(
  v.object({ kind: v.literal("building"), ..., errorMessage: v.optional(v.string()) }),
  v.object({ kind: v.literal("ready"), ..., errorMessage: v.optional(v.string()) }),
);
```

What an agent sees:

```
versions.errorMessage is optional, on a table that holds the version machine's state (versions.state). If one state has it, put it in that state's member of versionState in ./states; if several do, repeat it in each of their members with a shared spread; if every state does, make it a required field here. If it changes every few seconds (a driver's live location), give it a table of its own, keyed by this row's ID: here or in a state, every change rewrites the row the machine and its readers read. Only if it's app data that's optional in every state, keep it and say why: `// eslint-disable-next-line machines/no-optional-on-machine-tables -- <reason>`.

projects.state holds the project machine's state, so it must be required: every row is in exactly one state. For 'not started yet', add a state to projectState in ./states instead.

errorMessage is optional in every member of versionState, so it isn't any state's data. If every state has it, make it required; if only some do, keep it in just those states' members, with a shared spread. Only if it's app data that's optional in every state, keep it and say why: ...
```

It allows optional data inside one state's member (`hint?` on `failed`), a field required in some states and optional in others (a real per-state shape), and optional fields on tables no machine holds.

The advice on fast-changing data is new in v3. v2's message sent a driver's live position into the `picked_up` state's data, which makes every ping a step (scenarios B, dispatch). On its own table, a ping touches nothing the machine or the delivery's readers read.

It misses: "maybe" data that isn't optional (a `""` sentinel, an empty `v.array`, `v.any()`, a `v.record`), which only review catches; and, without types, a union built by a helper function or imported for a table `ownership.json` doesn't list. `convex/` is linted with types, which see both.

## `no-direct-state-writes`

Refuses a write that sets a machine's state field (`projects.state`, `versions.state`), and any insert or replace on a machine's table, since both write the state. It follows the db however it's reached (`ctx.db`, `const { db } = ctx`, `({ db }) =>`, `ctx.db as any`, `const { patch } = ctx.db`, `ctx.db.patch.bind(ctx.db)`, `ctx["db"]["patch"]`), and the value however it's built (shorthand, spreads, conditional spreads, computed keys with a const name, `update.state = ...` and `Object.assign(update, ...)` before the call). With types it also reads an ID's table (`patch(projectId, ...)`) and the fields of any typed value, spread or parameter.

```
This patch writes `state`, the project machine's state on projects. Only the machine changes it: send it an event with `project.send(ctx, id, event)` (convex/project.ts). If no event does what you need, add a transition to the machine.

versions rows hold the version machine's state (state), so they're created by `version.create(ctx, fields)` (convex/version.ts), which checks it starts in a start state and arms its timers. Don't insert them directly.

A replace on projects rewrites the project machine's state (state). Patch the app's own fields instead, and change the state by sending an event with `project.send(ctx, id, event)` (convex/project.ts).
```

With no table to go on (an ID without types, a table name in a variable), any machine's field counts, and the message asks for the table to be named.

It's off for `convex/lib/machine.ts` (the library writes the state), and for the tests, `types.check.ts` and the fixtures, which write it on purpose to prove the guards refuse it. Machine modules aren't exempt: an effect returns the next state's data and the library writes it, and the runtime guard refuses an effect's own write.

It misses a key or value only known at runtime (`patch(table, id, args.value)`, `{ [pickField()]: x }`, a `Record<string, unknown>`), spread arguments (`patch(...args)`), a helper that wraps the db, and writes made in another function through `ctx.runMutation`. The compile-time types and the runtime guard (`STATE_WRITE_OUTSIDE_MACHINE`) in `convex/functions.ts` still cover the app's mutations. The rule's value on top of them is the cast: when the types refuse a write, an agent's next move is often `ctx.db as any`, and this catches that before a test does.

## The escape hatch

```ts
// eslint-disable-next-line machines/no-optional-on-machine-tables -- the kid's own label, the same in every state
nickname: v.optional(v.string()),
```

`require-disable-reason` refuses a disable that turns off a machines rule without `-- <reason>`, and a bare `eslint-disable` with no rule names (it turns these off too) without one. A disable that names only other rules is left alone. The reason shows up in the diff, which is the point.

## `ownership.json`

Generated by `ownership.ts` from the machines themselves: it imports every module under `convex/` that calls `defineMachine` (except the test-only fixtures) and reads each machine's name, table and field. Both rules read it from `settings.machines`, so they know the tables in `convex/schema.ts`, which imports its unions from `states.ts`, without types. `npm run lint` fails if it's out of date.

## ESLint or the schema check

`schema-check.ts` does the first rule's job on the schema object instead of the code: it walks the validators Convex checks every row against, using the same ownership.

| | Lint rule | Schema check |
| --- | --- | --- |
| Sees | The code, as far as the file (and types) show it | The real validators, after every helper, spread and import |
| Points at | The line, in the editor and in `eslint` output | A path (`versions.errorMessage`), in a test failure |
| Escape hatch | `eslint-disable-next-line ... -- <reason>`, next to the field | An entry in `allowed`, with its reason, in the test |
| Size | About 260 lines, plus 200 of shared AST and type helpers | About 80 lines |
| Covers writes | `no-direct-state-writes` | No: a schema has no writes |

Recommendation: keep both, and treat the schema check as the one that can't be fooled. It's small, exact, and it catches what the rule misses without types (a helper-built union, an import the ownership doesn't list). The lint rule earns its place by speaking at the line, while an agent is editing, with a message that says where the data goes. The write rule has no schema-level equivalent, so it stays either way. If only one schema guard is wanted, keep the schema check.

## Tests

`npm run lint` runs them (`vitest.config.ts`, in Node): RuleTester cases for both rules, with the mistakes an agent makes and code that must pass, syntax-only and with types (`fixture/`); the escape hatch end to end; and the schema check on the app's schema, the fixtures' and the same mistakes.
