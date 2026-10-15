You are reviewing v3 of a small Convex-native state machine library and its example app. Be blunt and specific; no praise, no summary of what's good. Don't edit any files.

## What it is and what it's for
- **The library:** each machine's states are a Convex union of objects in the schema, tagged with `kind`, on a `state` field (or `<name>State`). Nothing else about the machine is on the app's row. The machine definition holds only the rules: events grouped by who may send them (public, `server`, another machine), timers as events, guards, effects, links to other machines, and groups. A small component (`machineStore`) holds timers' bookkeeping, history and receipts.
- **The owner's goal:** the simplest design that covers real apps cleanly, is easy to understand, and is a perfect fit for Convex. The main selling point is a diagram that's one-to-one with the code, because it's generated from the definition. Agents write most of the code now, so the design must also be hard for an agent to misuse.

## Read
`README.md` (start here), `convex/lib/machine.ts`, `convex/lib/mermaid.ts`, `convex/machines.ts`, `convex/functions.ts`, `convex/states.ts`, `convex/schema.ts`, `convex/project.ts`, `convex/version.ts`, the `machineStore` component (under `convex/`), the tests in `convex/`, `eslint-rules/README.md` and `docs/diagrams.md`.

Ignore `scenarios-a/` and `scenarios-b/`. They're being ported right now and are incomplete.

## Answer in markdown, with these sections
1. **Verdict, in three sentences:** would you use this in a real Convex app? Is it as simple as it could be?
2. **Top 10 issues, ranked:** correctness bugs first, then unnecessary complexity, then Convex fit, then API clarity. For each: the file and line or symbol, what's wrong, and a concrete fix.
3. **What to delete or merge** to make it simpler. Be specific: name the concept, option or file, and say what replaces it.
4. **Challenge these three choices:**
   - (a) Links are declared on the transition (`sends: "project.BUILD_SUCCEEDED"`) and also sent in effect code (`send(project, id, event)`), and a refused link is returned and recorded rather than rolling back the sender.
   - (b) Timers and history live in a separate component, registered by import, instead of on the row. That costs extra component calls per step, and the row doesn't show when it times out.
   - (c) `expectedState` compares the whole state the caller saw, instead of a version number.
   For each: keep it, change it, or remove it, and why.
5. **Known weak spots; say which really matter:**
   - server-only events are enforced with a `Symbol` mark on ctx, which catches mistakes but not deliberate misuse;
   - guards' ctx is typed as a full query ctx, but only `db` reads and `auth` work at runtime;
   - a `requestId` retry returns only `{status, from, to}`, not the first result;
   - the old link-loop check was removed, leaving an untested depth limit of 8;
   - a stuck timer's record stays in the component.
6. **One alternative design that would be simpler overall,** if you see one, sketched in code in under 40 lines.
