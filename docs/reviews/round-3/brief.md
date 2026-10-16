You are reviewing v5 of a small Convex-native state machine library and its example app. This is review round 3. Round 1 reviewed v3, round 2 reviewed v4, and v5 applies round 2's findings. Be blunt and specific; no praise. Don't edit any files.

## What it is and what it's for
- **The library:**
  - Each machine's states are a Convex union of objects in the schema, tagged with `kind`, on a `state` field (or `<name>State`).
  - Nothing else about the machine is on the app's row. Timers' bookkeeping and history live in two library tables the app spreads into its schema (`...machineTables`).
  - The machine definition holds the rules: events grouped by sender (a named caller role, `server`, or another machine), timers as events, named guards with a "why not", effects that return the whole next state, declared links to other machines with a required refusal policy, and a `start` transition for creating rows.
  - A catalog (`defineMachines`) registers them all, and gives the app two mutation builders: a guarded one, and an internal one whose ctx carries a brand that server events need.
- **The owner's goal:** the simplest design that covers real apps cleanly, is easy to understand, and is a perfect fit for Convex. The main selling point is a diagram that's one-to-one with the code. Agents write most of the code, so the design must be hard to misuse. The owner said explicitly: don't overcomplicate it, find the simplest solution that works.
- **The owner's fixed preferences:** the state union with the `kind` tag; nothing but the state on the app's row; and a lint rule against optional fields on machine tables. Challenge them only if you have a strong reason.

## Read
- `README.md` (start here; it lists each round-2 decision, what was rejected, and why).
- `convex/lib/machine.ts`, `convex/lib/mermaid.ts`, `convex/machines.ts`, `convex/functions.ts`, `convex/states.ts`, `convex/schema.ts`, `convex/project.ts`, `convex/version.ts`, `convex/projects.ts`, the tests in `convex/`, `eslint-rules/README.md` and `docs/diagrams.md`.
- `docs/reviews/round-2/*.md`: the round-2 reviews of v4.

Ignore `scenarios-a/` and `scenarios-b/`. They're being ported onto v5 right now.

## Context: v5 got bigger
To fix round 2, `convex/lib/machine.ts` grew from 1,031 lines to 1,246 (21%), with 14 error codes. The app's two machine files went from 229 to 249 lines. Ten real scenarios (orders, subscriptions, approvals, support tickets, job queues, bookings, a game lobby, publishing, KYC and delivery dispatch) were ported onto v4. All ten fit, but v4 made them safer, not smaller. What they still asked for, with how many of the ten needed it:
- link targets and payloads typed against the receiving machine (7); v5 tried and didn't, see its README, decision 9;
- one event accepted from several kinds of sender (2);
- creating child rows when a row is born (2);
- protecting fields every state shares, like a subscription's `plan`, which any mutation can patch today without the machine's event (2);
- a webhook dedupe helper (2);
- KYC's suspend and restore, which needs a guarded transition and a guard per state it can return to (1).

## Answer in markdown, with these sections
1. **Verdict, in three sentences:** better than v4? Would you use it now in a real app? Is it as simple as it could be?
2. **Round-2 issues not fixed, or fixed badly,** with file and line.
3. **New issues in v5, ranked:** correctness first, then complexity, then Convex fit, then API clarity. Each with a concrete fix, and a reproduction where you can.
4. **Simplicity.** List the concepts an agent has to learn to write a new machine with this library. Which features aren't pulling their weight? Propose specific deletions or merges that keep the correctness that matters, with roughly what each saves. If you'd design it fundamentally simpler, sketch how, in under 30 lines.
5. **The author's three doubts, with your call on each:**
   - (a) A machine call that throws fails the mutation even if the handler catches it: the builder throws it again when the handler returns. That includes errors thrown before anything was written (`NOT_FOUND`, `CONCURRENT_SEND`), and only the app's builders do it, not the raw ones or `t.run`.
   - (b) History is ordered by `_creationTime`, which v5 relies on stepping on every insert within one transaction. The author measured that on a local backend; Convex doesn't document it. The brief had asked for a per-transaction counter instead.
   - (c) `inspect` tries an event that needs a payload without one, and detects whether a guard reads the payload with a Proxy. A guard that reads it through `Object.keys` or a spread sees no payload, rather than answering `needs_input`.
6. **The scenarios' asks above:** for each, say add it to the library, document a pattern, or leave it unsupported, and why.
7. **The diagram.** Is it one-to-one with what executes? Find any case where the generated diagram and the behaviour differ, or where the code says something the diagram can't show.
8. **The single change that would most improve it.**
