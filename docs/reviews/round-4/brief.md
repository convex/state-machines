You are reviewing v6 of a small Convex-native state machine library and its example app. This is review round 4. Rounds 1 to 3 reviewed v3, v4 and v5; v6 applies round 3's findings. The goal now is to find out whether it's ready, so be blunt and specific, no praise, and separate what blocks real use from what's merely nice. Don't edit any files.

## What it is and what it's for
- **The library:**
  - Each machine's states are a Convex union of objects in the schema, tagged with `kind`, on a `state` field (or `<name>State`).
  - Nothing else about the machine is on the app's row. Timers' bookkeeping and history live in two library tables the app spreads into its schema (`...machineTables`).
  - The machine definition holds the rules: events grouped by sender (a named caller role, `server`, or another machine), timers as events, named guards with a "why not", effects that return the whole next state, declared links to other machines with a required refusal policy, and a `start` transition for creating rows.
  - A catalog (`defineMachines`) registers them all, and gives the app two mutation builders: a guarded one, and an internal one whose ctx carries a brand that server events need.
- **The owner's goal:** the simplest design that covers real apps cleanly, is easy to understand, and is a perfect fit for Convex. The main selling point is a diagram that's one-to-one with the code. Agents write most of the code, so the design must be hard to misuse. The owner said explicitly: don't overcomplicate it.
- **The owner's fixed preferences:** the state union with the `kind` tag; nothing but the state on the app's row; history optional per machine; and a lint rule against optional fields on machine tables. Challenge them only if you have a strong reason.

## Read
- `README.md` (start here; it lists each round-3 decision, what was rejected, and why, plus the patterns and what isn't supported).
- `convex/lib/machine.ts`, `convex/lib/mermaid.ts`, `convex/machines.ts`, `convex/functions.ts`, `convex/states.ts`, `convex/schema.ts`, `convex/project.ts`, `convex/version.ts`, `convex/projects.ts`, the tests in `convex/`, `eslint-rules/README.md` and `docs/diagrams.md`.
- `docs/reviews/round-3/*.md`: the round-3 reviews of v5.

Ignore `scenarios-a/` and `scenarios-b/`. They're being ported onto v6 right now.

## Context
- `convex/lib/machine.ts` is 1,196 lines (1,393 through prettier at 150 columns): v5 was 1,246 (1,418), v4 1,031 (1,148).
- v6's biggest changes: `ignore` links run the receiver in a Convex sub-transaction (`ctx.runMutation` on the catalog's `deliver` mutation), which replaced v5's walk over every link chain a timer reaches; links carry no payloads; re-entry, labels, `expectedState` and inspect's Proxy are deleted; and the round-3 bugs are fixed with regression tests.

## Answer in markdown, with these sections
1. **Verdict, in three sentences:** better than v5? Would you use it now in a real app? Is it as simple as it could be?
2. **Round-3 issues not fixed, or fixed badly,** with file and line.
3. **New issues in v6, ranked:** correctness first, then complexity, then Convex fit, then API clarity. Each with a concrete fix, and a reproduction where you can.
4. **Simplicity:** anything else you'd delete or merge, keeping the correctness that matters, with roughly what each saves. Only cuts you'd actually make.
5. **The author's three doubts, with your call on each:**
   - (a) `ignore` isolates everything below it, including a receiver that throws (a bug), and running out of link depth or budget. So a receiver's bug is undone and recorded as `ignored`, the sender's step stands, and nothing retries. v5 failed the whole mutation instead, so the caller (the build pipeline) retried after a fix. The alternative: isolate refusals only (a polite "no", including a refused rollback link further down), and let a throw fail the sender's step as anywhere else.
   - (b) `project.results.*` are new API: validators for the library's result shapes, so endpoints can declare `returns`. Keep them, or let apps write their own?
   - (c) The sub-transaction delivery costs about 0.5 ms per ignored link, and Convex caps nested calls at 8 below the top function, which equals `LINK_DEPTH`. A step that is itself called through `runMutation` reaches the cap a level sooner. Any problem with relying on it?
6. **The diagram:** anything still not one-to-one with what executes?
7. **Before production:** the complete list of what must change before you'd use this in a production Convex app. Blocking items only, each with file and line. If nothing blocks, say so plainly.
8. **The single change that would most improve it.**
