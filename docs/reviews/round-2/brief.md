You are reviewing v4 of a small Convex-native state machine library and its example app. This is review round 2. Round 1 reviewed v3, and v4 applies its findings. Be blunt and specific; no praise. Don't edit any files.

## What it is and what it's for
- **The library:**
  - Each machine's states are a Convex union of objects in the schema, tagged with `kind`, on a `state` field (or `<name>State`).
  - Nothing else about the machine is on the app's row. Timers' bookkeeping and history live in two library tables the app spreads into its schema (`...machineTables`).
  - The machine definition holds the rules: events grouped by sender (a named caller role, `server`, or another machine), timers as events, named guards with a "why not", effects that return the whole next state, declared links to other machines, and a `start` transition for creating rows.
  - A catalog (`defineMachines`) registers them all.
- **The owner's goal:** the simplest design that covers real apps cleanly, is easy to understand, and is a perfect fit for Convex. The main selling point is a diagram that's one-to-one with the code. Agents write most of the code, so the design must be hard to misuse.
- **The owner's fixed preferences:** the state union with the `kind` tag; nothing but the state on the app's row; and a lint rule against optional fields on machine tables. Challenge them only if you have a strong reason.

## Read
- `README.md` (start here; it lists each round-1 decision and why).
- `convex/lib/machine.ts`, `convex/lib/mermaid.ts`, `convex/machines.ts`, `convex/functions.ts`, `convex/states.ts`, `convex/schema.ts`, `convex/project.ts`, `convex/version.ts`, the tests in `convex/`, `eslint-rules/README.md` and `docs/diagrams.md`.
- `docs/reviews/round-1/*.md`: the round-1 reviews, if they exist in this repo.

Ignore `scenarios-a/` and `scenarios-b/`. They're being re-ported right now.

## Answer in markdown, with these sections
1. **Verdict, in three sentences:** better than v3? Would you use it now? Is it as simple as it could be?
2. **Round-1 issues not fixed, or fixed badly,** with file and line.
3. **New issues in v4, ranked:** correctness first, then complexity, then Convex fit, then API clarity. Each with a concrete fix.
4. **What to delete or merge next,** with specifics.
5. **The author's three doubts, with your call on each:**
   - (a) A refused link rolls the sender back by default, including from a timer. A stray version's timeout then never refunds.
   - (b) Link code (`to`, `payload`) lives in a `links` map keyed `"machine.EVENT"`, apart from the transition that declares it. Payload types to the other machine are only checked at runtime. `from` overlaps with payloads.
   - (c) `sendServer` skips role checks, enforced only by a lint rule that looks for an enclosing `internalMutation`.
6. **History is now always on.** The owner wants it optional per machine, to save a write per step. Agree?
7. **The single change that would most improve it.**
