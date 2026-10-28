# Let's Build It

The app the root README walks through: kids build games by prompting an AI. A **project** goes from no app, to building, to ready, and through editing when the kid changes it. Each build is a **version**, with a 20-second watchdog, fallback models, and a refund if it fails. It installs `@convex-dev/state-machines` the way any app would.

## Running it

Run `npm install` at the repo root first: this folder's package resolves to the root's. Then, from here:

```bash
npm run dev        # an anonymous local backend on 3300/3301
npx convex run seed:seed   # Mia, 40 credits and two projects: prints their IDs
npx convex run --identity '{"subject":"mia"}' projects:send '{"projectId":"<project>","event":{"type":"BUILD"}}'
npx convex run projects:report '{"versionId":"<version>","event":{"type":"SUCCEEDED"},"reportId":"r1"}'
npm run diagrams   # rewrite docs/diagrams.md from the machines
```

The tests run from the repo root, with every other suite: `npm test`.

## Files

- `convex/states.ts`, `convex/schema.ts`: the two state unions, and the tables they're on. A version's watchdog is in `stateTimers`, beside its state.
- `convex/project.ts`, `convex/version.ts`: the two machines, their rules then the code behind them.
- `convex/machines.ts`: the catalog, the delivery mutation, and the operator's `failedTimers`, `rearmTimer` and `pruneHistory`.
- `convex/functions.ts`: the guarded `mutation` and `internalMutation`, and the branded `internalQuery`, which the app's code imports.
- `convex/projects.ts`: the endpoints: create a project, send it an event, the pipeline's reports, what the kid can do next, and its history.
- `convex/crons.ts`: every five minutes, `checkTimers` throws while a timer's delivery has failed.
- `convex/letsBuildIt.test.ts`, `convex/writeGuard.test.ts`: the lifecycle, the watchdog, the bugs a hand-written version of this had, and the write guard.
- `convex/types.check.ts`: compile-time probes. Each `@ts-expect-error` must be an error.
