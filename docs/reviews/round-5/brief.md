You are reviewing v7 of a small Convex-native state machine library and its example app. This is review round 5, a confirmation round. Rounds 1 to 4 reviewed v3 to v6. In round 4, all three reviewers agreed on one blocker (an `ignore` link swallowing a receiver's bug) plus a short list of small fixes; v7 applies them and nothing else. Be blunt and specific, no praise, and keep to what blocks real use. Don't edit any files.

## What it is and what it's for
- **The library:** each machine's states are a Convex union of objects in the schema, tagged with `kind`, on a `state` field (or `<name>State`). Nothing else about the machine is on the app's row; timers' bookkeeping and history live in two library tables the app spreads into its schema (`...machineTables`). The machine definition holds the rules: events grouped by sender (a named caller role, `server`, or another machine), timers as events, named guards with a "why not", effects that return the whole next state, declared links to other machines with a required refusal policy, and a `start` transition for creating rows. A catalog (`defineMachines`) registers them all, takes Convex's raw builders, and returns the app's two guarded builders.
- **The owner's goal:** the simplest design that covers real apps cleanly, is easy to understand, and is a perfect fit for Convex. The main selling point is a diagram that's one-to-one with the code. Agents write most of the code, so the design must be hard to misuse.
- **The owner's fixed preferences:** the state union with the `kind` tag; nothing but the state on the app's row; history optional per machine; a lint rule against optional fields on machine tables.

## Read
- `README.md`, especially "Changes from v6" and the decisions.
- `convex/lib/machine.ts`, `convex/lib/mermaid.ts`, `convex/machines.ts`, `convex/functions.ts`, `convex/projects.ts`, `convex/project.ts`, `convex/version.ts`, the tests in `convex/`, and `docs/diagrams.md`.
- `docs/reviews/round-4/*.md`: the round-4 reviews of v6, with their blockers.

Ignore `scenarios-a/` and `scenarios-b/`. They're being ported onto v7 right now.

## Round 4's blockers, which v7 says it fixed
1. `ignore` isolates refusals only (a `rejected` result, or `LINK_REFUSED` from below, identified by code); a receiver's bug, `LINK_DEPTH`, `LINK_BUDGET` and Convex's nesting error fail the sender's step.
2. The link budget comes back from every isolated delivery, refused branches included.
3. `LINK_DEPTH` is 4, below Convex's nesting cap of 8.
4. The internal brand can't be borrowed: `defineMachines` takes the raw builders and returns the guarded ones; `machines.guard` and `machines.internal` are gone.
5. A timer's deletion counts as a write before its guards run.
6. Binary state can't lose an update.
7. Validation errors carry no stored values.
8. `next` is frozen once, before links see it.
9. The operator functions are typed `& InternalCtx`.
10. Let's Build It's `addCredits` refuses non-finite amounts and balances.

## Answer in markdown, with these sections
1. **Verdict, in three sentences:** are round 4's blockers fixed? Would you use it now in a real app? Is it as simple as it could be?
2. **Round 4's blockers, one line each:** fixed, fixed badly, or not fixed, with file and line for anything not cleanly fixed.
3. **New blocking issues in v7,** with a reproduction where you can. Only things that would stop you shipping it.
4. **The author's three doubts, with your call on each:**
   - (a) Convex's undocumented `_handler` on any registered function still runs its builder on whatever ctx it's given, so app code could use it to get the brand (the tests do). The README says so. Acceptable, or does it need closing?
   - (b) `results` validators throw until their machine is in the catalog, which works because every endpoint imports `functions.ts` (and so the catalog) first. An import-order dependency: acceptable?
   - (c) With refusal-only `ignore`, a timer whose receiver has a bug now fails its step and waits in `overdueTimers` for a fix and `rearmTimer`. Is that the right trade for timers, or should a timer's links isolate everything?
5. **Before production:** the complete list of what must change before you'd use this in a production Convex app. Blocking items only, each with file and line. If nothing blocks, say so plainly.
6. **Non-blocking:** at most three things you'd still change, most valuable first.
