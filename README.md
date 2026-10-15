# Convex-native state machines, v2: the schema is the state machine

A standalone prototype for the 15 October 2026 call with David Khourshid. It follows on from v1 (`xstate-convex-lab`, `convex/native` and `design/convex-native/README.md` on its `component-v0` tag), with Let's Build It as the example again.

Each machine's states are a plain Convex `v.union` in the schema, one member per state, each with its own data. The machine holds only the rules. Let's Build It is now two machines with a declared link between them: a **version** owns its build (and the 20-second watchdog), and a **project**'s stage follows its versions.

```bash
npm install
npm run check        # tsc on convex/, scripts/ and eslint-rules/, 34 tests, diagrams up to date, and lint
npx tsx scripts/diagrams.ts                # rewrite docs/diagrams.md
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3240 --local-site-port 3241
npx convex run seed:seed                   # Mia, "Space cat game" (v1, v2), "Maths quiz"
npx convex dashboard                       # the tables, on this local deployment
```

## What changed from v1, and why

| | v1 | v2 |
| --- | --- | --- |
| Where states live | `defineMachine` declared them; `machine.field()` made a `{ state, rev, enteredRev, timer }` field | The schema declares them as a union; the machine reads them off it |
| A state's data | Loose optional fields on the row (`current?`, `building?`) next to the machine's field | Part of that state's union member, so `building` can't exist without its version |
| Bookkeeping | `rev` and `enteredRev` on every row, `timer` optional | A timed state's member has `timer: machineTimer`; `rev` is opt-in (`rev: "stageRev"`); no `enteredRev` |
| Transitions | Named effects ran side effects; the field was written by the library | The effect also **returns the next state's data**, checked by TypeScript against that member |
| Let's Build It | One machine; versions were rows the effects edited | Two machines, `project` and `version`, linked by declared `starts` and `sends` |
| Hierarchy | By name (`"ready.idle"`) | Unions are flat, so the machine declares `groups` (`hasApp: ready, editing`) |
| Writes | Nothing stopped app code changing `build.state` | The app's `mutation` refuses it, at compile time and at runtime |

Why: Mike's brief. A discriminated union in the schema is almost a state machine already, adding a state is adding a member, and a deploy checks every row against it. v1's `build` field mixed app data with machine bookkeeping, and in the real Let's Build It a version has its own lifecycle that the project's stage mostly follows.

## The schema

`convex/states.ts`, used by `convex/schema.ts` (`stage: projectStage`, `build: versionBuild`):

```ts
export const projectStage = v.union(
  v.object({ status: v.literal("noApp") }),
  v.object({ status: v.literal("building"), building: v.id("versions") }),
  v.object({ status: v.literal("failed"), lastBuild: v.id("versions") }),
  v.object({ status: v.literal("ready"), current: v.id("versions") }),
  v.object({ status: v.literal("editing"), current: v.id("versions"), building: v.id("versions") }),
  v.object({ status: v.literal("deleted"), deletedAt: v.number() }),
);

export const versionBuild = v.union(
  v.object({ status: v.literal("building"), model: v.string(), timer: machineTimer }),
  v.object({ status: v.literal("ready"), model: v.string(), builtAt: v.number() }),
  v.object({ status: v.literal("failed"), model: v.string(), error: v.string(), refunded: v.number() }),
  v.object({ status: v.literal("timedOut"), model: v.string(), refunded: v.number() }),
  v.object({ status: v.literal("cancelled"), refunded: v.number() }),
);
```

A seeded project in the dashboard is `{ accountId, name, nextNumber, stage: { status: "ready", current: "j97..." }, stageRev: 4 }`, and a building version has `build: { status: "building", model: "primary", timer: { job, dueAt, attempt: 0 } }`. Credits stay plain app data on `accounts`.

Both shapes work: a union **field** (the default here, and a row can hold several machines, tested on a fixture `lamps` row with `power` and `color`), or the **row** itself as the union (`defineTable(v.union(...))`, tested on a fixture `tickets` table, where fields in every member are the app's and the rest is each state's).

## The two machines

`convex/version.ts` (abridged):

```ts
export const version = defineMachine({
  id: "version",
  table: "versions",
  field: "build",
  initial: "building",
  events: { SUCCEEDED: {}, FAILED: { error: v.string() }, TRY_FALLBACK: {} },
  receives: { CANCEL: { from: "project" } }, // only the project's link can send it
  guards: { hasFallbackModel: { description: "There's no other model left to try." } },
  effects: {
    finish: { returns: "ready", description: "Saves the app." },
    refundTimeout: { returns: "timedOut", description: "Gives the build's credits back." },
    // tryNextModel, refundFailure, refundCancel ...
  },
  states: {
    building: {
      after: { ms: 20_000, to: "timedOut", effect: "refundTimeout", sends: toProject("BUILD_FAILED") },
      on: {
        SUCCEEDED: { to: "ready", effect: "finish", sends: toProject("BUILD_SUCCEEDED") },
        FAILED: { to: "failed", effect: "refundFailure", sends: toProject("BUILD_FAILED") },
        TRY_FALLBACK: { guard: "hasFallbackModel", effect: "tryNextModel" }, // stays; same deadline
        CANCEL: { to: "cancelled", effect: "refundCancel" }, // the project asked: no sends back
      },
    },
    ready: { final: true }, failed: { final: true }, timedOut: { final: true }, cancelled: { final: true },
  },
}).implement({
  guards: { hasFallbackModel: (_ctx, { state }) => nextModel(state.model) !== undefined },
  effects: {
    finish: async (_ctx, { state }) => ({ model: state.model, builtAt: Date.now() }),
    refundTimeout: async (ctx, { row, state }) => ({ model: state.model, refunded: await refund(ctx, row) }),
    // ...
  },
});
// toProject(event) is { machine: "project", event, to: "projectId" }
```

`convex/project.ts` (abridged):

```ts
export const project = defineMachine({
  id: "project",
  table: "projects",
  field: "stage",
  rev: "stageRev",
  initial: "noApp",
  events: { CREATE: {}, EDIT: { prompt: v.string() }, RETRY: {}, PROMOTE: {}, DELETE: {} },
  receives: { BUILD_SUCCEEDED: { from: "version" }, BUILD_FAILED: { from: "version" } },
  guards: { canAffordBuild: {...}, canAffordEdit: {...}, hasEarlierVersion: {...} },
  effects: {
    startBuild: { returns: "building", description: "Spends 9 credits and starts a version." },
    useFirstBuild: { returns: "ready", description: "The new version is the app." },
    markDeleted: { returns: "deleted", description: "Notes when it was deleted." },
    // startEdit, keepFailedBuild, useEdit, keepCurrent, useEarlierVersion ...
  },
  groups: {
    hasApp: { label: "Has a working app", states: ["ready", "editing"],
              on: { DELETE: { to: "deleted", effect: "markDeleted" } } },
  },
  states: {
    noApp: { on: { CREATE: { to: "building", guard: "canAffordBuild", effect: "startBuild", starts: "version" } } },
    building: { on: {
      BUILD_SUCCEEDED: { to: "ready", effect: "useFirstBuild" },
      BUILD_FAILED: { to: "failed", effect: "keepFailedBuild" },
      DELETE: { to: "deleted", effect: "markDeleted",
                sends: { machine: "version", event: "CANCEL", to: "stage.building" } },
    } },
    // failed (RETRY), ready (EDIT, PROMOTE), editing (its own DELETE wins over the group's), deleted
  },
}).implement({
  effects: {
    startBuild: async (ctx, { row }) => ({ building: await startVersion(ctx, row, "create", ...) }),
    useFirstBuild: async (_ctx, { state }) => ({ current: state.building }),
    markDeleted: async () => ({ deletedAt: Date.now() }),
    // ...
  },
  history: { record: (event) => (event.type === "EDIT" ? { prompt: event.prompt } : undefined), keep: 500 },
});
```

Every state in the union must have rules, and nothing else may. A transition into a state with data needs an effect whose `returns` is that state, and the effect's code must return that member's data. Each mistake is a compile error with a reason, proved by `convex/types.check.ts`, for example:

```
Type '{ to: "ready"; effect: "refund"; }' is not assignable to type '... & "refund returns failed's data, not ready's"'.
Type '{ to: "ready"; }' is not assignable to type '... & "ready has data, so this needs an effect that returns it"'.
Type 'Promise<{ model: string; }>' is not assignable to type 'Promise<{ error: string; model: string; refunded: number; }>'.
```

Effects get the row and the state narrowed to the states they run from (`state.building` in `useFirstBuild`) and the event narrowed to the events that trigger them (`event.prompt` in `startEdit`). Guards are named, async and read-only, as in v1, and `inspect` still says what each event would do now, and why not.

## How the link works

The links are data on transitions, so the manifest and the diagrams can draw them:

- **`starts: "version"`** on CREATE, RETRY and EDIT. The effect calls `version.create(ctx, fields, { model })`, which inserts the version in `building` and arms its timer, in the same mutation. `create` refuses to run inside another machine's step that doesn't declare `starts` (`UNDECLARED_START`).
- **`sends: { machine, event, to }`** on the version's three natural ends, and on the project's DELETE while building or editing. After the step's row is saved, the library reads the target's ID from the row as it was before the step (`projectId`, `stage.building`) and runs the target's step in the same transaction. The target only accepts events it declares in `receives` from that sender, so no caller can send BUILD_SUCCEEDED. An effect that calls another machine's `send` itself is refused (`UNDECLARED_SEND`).
- **No loops.** CANCEL declares no `sends`, so a parent-initiated cancel doesn't notify the parent back. The library also refuses a send back to a row already in the chain (`LINK_LOOP`).
- **All or nothing.** A link the target refuses throws (`LINK_REJECTED`), and so does anything else in the chain, so both machines roll back together. Tested: the project's half of a build succeeding crashes, and the version stays `building`.
- `checkLinks` checks the links across machines (each send names an event the target receives from the sender), in a test and in the diagram script.

`docs/diagrams.md` has a `stateDiagram-v2` per machine and a combined view with the links as dotted arrows, all generated from the manifests.

## Write enforcement

`convex/functions.ts` builds the app's `mutation` and `internalMutation` with `guardWrites([project, version])`:

- **Compile time.** `ctx.db.patch("projects", id, { stage: ... })` is an error (`"stage belongs to a machine: use its send()"`), as are `stageRev`, `versions.build`, inserting a project or version (`"projects rows are created by their machine's create()"`) and replacing one.
- **Runtime.** The same wrapper throws `STATE_WRITE_OUTSIDE_MACHINE` if a write changes a machine's fields, so casts and plain JS are caught too. Effects get it as well. The library writes through the db underneath. Tested in `writeGuard.test.ts`.

It only covers code that uses these builders. A raw `mutation` from `_generated/server`, a dashboard edit or an import can still write anything. The lint rules in `eslint-rules/` close most of the first: `no-direct-state-writes` flags a patch, insert or replace that writes a machine's state field from anywhere, and `no-optional-on-machine-tables` stops a table that holds a machine's state from growing optional fields beside it (see `eslint-rules/README.md` for what each one misses). It also costs a read: a patch or replace on a machine's table reads the row first, to see whether a machine field changed.

## What got simpler

- No `enteredRev`, and no machine field to design: the timer is part of the timed state's data, so leaving the state drops it, and a late delivery finds nothing to fire.
- The dashboard shows each row's state and only that state's data. "Every building version" is an index on `build.status`.
- Version and project each own what they own. The watchdog, fallback models and refunds are the version's; the project only reacts. v1's `refundBuild` with an `ending` param became three effects that each say what they produce.
- Migrations: adding a state is adding a member and its rules, and the compiler lists every place that needs them.

## What got harder

- **Creating a row straight into a timed state.** The timer's job needs the row's ID, and Convex can't give one out before the insert, so `create` inserts, schedules, then patches the job in. That's why `timer.job` is optional in `machineTimer` (it's also missing once a timer is stuck).
- **"Is this delivery still current?"** A scheduled function can't learn its own job ID, so each delivery carries the timer's `dueAt` and `attempt` and fires only if the row still holds that timer. It does the job `enteredRev` did, without a field.
- **Type errors.** Checking an inferred literal type against a mirror of itself works, but a conflicting literal collapses the intersection to `never` with a useless message, so the check now puts a reason string where the problem is. The messages are still long. An invalid `field` cascades into every state.
- **Effects are tied to one target state.** An effect returns one state's data, so the project has 8 small effects instead of v1's 6.
- **TypeScript doesn't flag extra keys in an async effect's returned object.** On a row union that could rewrite a shared field, so the library refuses unknown keys at runtime (`BAD_EFFECT_DATA`).
- **Cross-machine names aren't type-checked.** `sends: { machine: "project", event: "BUILD_SUCCEEDED" }` is a string pair, because each machine module would otherwise import the other's type. `checkLinks` and the runtime check them instead.
- **Registration is by import.** Links and timers find machines in a registry filled when their modules load, so `convex/timers.ts` imports both machines. All timers go through one mutation named by path (`"timers:fire"`) to keep `internal` out of the machines' types.
- **Effects' `ctx` is typed as the plain `MutationCtx`.** Typing it with the guarded db would make each machine's type depend on every machine's. The runtime guard still covers effects.

## What still doesn't fit

- **Parallel states.** Two machines on one row is the answer, and it works (`lamps.power` and `lamps.color`). Regions that react to each other don't fit.
- **History states, entry and exit effects, `always` transitions.** Not built.
- **Groups.** They share transitions, but a group can't be a target (no initial child, because a union member has to be chosen) and can't have a transition that stays put (each of its states has different data).
- **One effect returning data for several states** (a union return) isn't supported.
- **History without `rev`.** The copied component orders history by `rev`, so history needs `rev`. The version machine has neither.

## Open questions

1. Should links be declared on transitions (as here), or in one place that names both machines, so the types can check them?
2. Could Convex hand out an ID before an insert, or let a scheduled function read its own job ID? Either would remove the optional `timer.job` and the `(dueAt, attempt)` check.
3. Is there room for schema-level write ownership in Convex ("only this module writes `projects.stage`"), so dashboard edits and raw mutations are covered too?
4. Should a state be able to say it's entered only by a link (`version.building` only via `starts`), so a stray `create` is refused?
5. One effect per target state, or allow an effect to return a union and check the member against `to` at runtime?
6. Is `status` the right fixed discriminant name, and `stage` and `build` the right field names?
7. What would David want from a declarative data form like this one, for Stately's tools (export, simulation, path generation from named guards)?

## Layout

```
convex/
  states.ts            the two unions, plain validators (projectStage, versionBuild)
  schema.ts            accounts, projects (stage, stageRev), versions (build)
  lib/machine.ts       machinesFor, defineMachine, implement, create/send/inspect, timers,
                       links, history calls, the write guard, checkLinks, the manifest
  lib/mermaid.ts       stateDiagram and linkedDiagram, from manifests
  machines.ts          the library bound to this schema and the history component
  project.ts           the project machine: rules, then guards and effects
  version.ts           the version machine
  functions.ts         the app's guarded mutation and internalMutation
  projects.ts          endpoints: createProject, send, report, nextSteps, versionSteps, ...
  timers.ts            the one timer mutation, timers:fire
  seed.ts              seed and reset
  history/             v1's nativeCharts component, renamed machineHistory
  fixtures/            test-only tables (lamps, tickets), their machines, raw writes
  letsBuildIt.test.ts  lifecycle, watchdog, the v1 bugs, transactions, links, receipts
  writeGuard.test.ts   the runtime guard
  shapes.test.ts       two machines on one row; a row that is the union
  types.check.ts       compile-time probe (each @ts-expect-error must be an error)
scripts/diagrams.ts    writes docs/diagrams.md (--check to verify)
docs/diagrams.md       generated Mermaid
```
