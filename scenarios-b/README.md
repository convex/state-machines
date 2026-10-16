# Scenarios B on v4: safer contracts, almost no code reduction

All five scenarios now use the root's unchanged v4 library. The catalog owns all nine machines, `...machineTables` replaces the component, births run start transitions, effects return whole states, roles check callers, and the library delivers declared links. All edits are inside `scenarios-b/`; nothing is committed.

v4 is a correctness and API change, not a substantial size win here. Machine files plus endpoints went from **1,150 to 1,158 code lines**. Put through the same TypeScript printer, they went from **1,078 to 1,079**. Outside-machine workaround counts went from **2 to 3**, because the identity webhook now owns its receipts. The big reduction was v2 to v3.

The lifecycle stories all work. Three small patterns remain in addition to KYC's history pattern: explicit deadlines for timers that re-enter the same kind, a driver role that needs the current row, and a scheduled-publish fallback when its parent was removed. None of the scenarios needs a hand-made timer or a follow-up dispatcher.

```bash
cd /Users/m5-mike/dev/me/convex-native-v4/scenarios-b
npm run check                       # typecheck, 72 tests, local lint, generated diagrams
npm run check:probes                # slower: independently remove all 29 expected-error directives
npm run measure                     # recount the pinned v3 sources against this working tree
npm run diagrams                    # regenerate docs/diagrams.md and every diagram below
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3260 --local-site-port 3261
npx tsx scripts/concurrency.ts 40 3
npx tsx scripts/concurrency.ts 100 10
```

Dependencies resolve from the root's installed packages, as before. These commands use this folder's configs, not the root check or `scenarios-a/`. The root's ESLint config excludes the scenario folders, so this folder now has its own `eslint.config.js`, including the `sendServer` boundary rule. Codegen was refreshed against the local backend; its API no longer references the component or the old timer module. The backend was stopped after verification.

## v2 → v3 → v4

Each arrow below means v2, then HEAD's v3 port, then this v4 port. A machine total includes `states.ts` plus its machine files. KYC's shared states are counted once under the history variant; the second-machine row is the incremental `parallel.ts`, which has a smaller onboarding story without appeals. It is not an equivalent replacement for every feature of the history variant.

| Scenario | Machine code lines, v2 → v3 → v4 | Endpoint code lines, v2 → v3 → v4 | Outside-machine workarounds, v2 → v3 → v4 | v4 verdict |
| --- | --- | --- | --- | --- |
| 6. Booking | 169 → 145 → **145** | 30 → 29 → **29** | 2 → 0 → **0** | **Fits as is** |
| 7. Lobby and match | 205 → 169 → **175** | 48 → 41 → **42** | 4 → 0 → **0** | **Fits as is** |
| 8. Publishing | 251 → 192 → **193** | 39 → 44 → **44** | 2 → 0 → **0** | **Fits with a pattern**: orphan timer fallback |
| 9. KYC, history as data | 290 → 202 → **197** | 53 → 47 → **50** | 4 → 1 → **2** | **Fits with a pattern**: explicit history |
| 9. KYC, second machine | 97 → 89 → **94** | Shared endpoint file | 0 → 0 → **0** | **Fits with a pattern**: access checks on user steps |
| 10. Delivery dispatch | 155 → 149 → **140** | 69 → 43 → **49** | 3 → 1 → **1** | **Fits with a pattern**: row-aware driver role |
| Shared workaround files | 48 → 0 → **0** | | | |
| **Total** | **1,215 → 946 → 944** | **239 → 204 → 214** | **15 → 2 → 3** | No story is rejected as a bad fit |

| Scenario | v2 verdict | v3 verdict | v4 verdict |
| --- | --- | --- | --- |
| Booking | Fits with a pattern | Fits, with one transient requested state | Fits as is; guarded birth removes requested |
| Lobby | Fits with a pattern, the most fragile | Fits | Fits as is; winner notification is library-owned |
| Publishing | Fits with a pattern | Fits | Fits with a pattern; remove needs a child fallback |
| KYC, history | Fits with a pattern, at a price | Fits with a cheaper pattern | Fits with a pattern; roles improve auth, history is still manual |
| KYC, second machine | Fits with a pattern | Fits with a pattern | Fits with a pattern; smaller, different suspension timing |
| Dispatch | Fits with a pattern; position does not fit | Fits, with position on its own table | Fits with a pattern; keep position on its own table |

### Counting honestly

`npm run measure` reads only v3's `scenarios-b/<path>` sources and the corresponding working files. Its baseline is pinned to `eb21b2059a7188e169649d53140c5ec72e6bb39b`, verified identical to HEAD's scenarios-b tree at task start, so the comparison survives committing this port. Code lines exclude blanks and comment-only lines; imports, braces and type declarations count. The v2 figures and old workaround counts come from `git show HEAD:scenarios-b/README.md`; v2 was not re-executed. v3 was re-counted, not re-run against v4's incompatible library. These are source and behavior comparisons, not latency benchmarks between deployed versions.

The main table uses v3's exact file sets and counting convention. It excludes tests, generated code, scripts, schema.ts, shared catalog/builders and the library. The schema grew from 74 to 79 code lines, the catalog from 9 to 20, and guarded builders from 5 to 8. Those shared files add another 19 lines, so the scenario source plus these shared files grows from **1,238 to 1,265**, before tests and tooling. The removed v3 component was shared infrastructure and is not silently counted as a per-scenario saving.

Raw line counts are affected by wrapping. The same TypeScript printer, comments removed, gives this comparison for each scenario's machine files plus endpoints:

| Scenario | v3 | v4 | Change |
| --- | ---: | ---: | ---: |
| Booking | 160 | 158 | -2 |
| Lobby | 192 | 195 | +3 |
| Publishing | 217 | 217 | 0 |
| KYC, history | 235 | 234 | -1 |
| KYC, second machine | 83 | 90 | +7 |
| Dispatch | 191 | 185 | -6 |
| **Total** | **1,078** | **1,079** | **+1** |

The outside-machine convention is also unchanged: a create followed by a step is not itself counted, and ordinary data queries, authentication and the location table are not workarounds. That does not make the cost disappear. In particular, publishing now creates the post, sends EDIT to create the revision, then writes its draft content, where v3 used two plain creates. That orchestration is included in its endpoint lines. Deadline fields, the driver-role narrowing and the orphan guard are inside machine files and included in their line counts.

The remaining outside-machine workaround fragments are small and explicit:

| Fragment | Count, v3 → v4 | Code lines, v3 → v4 | Where |
| --- | --- | --- | --- |
| Second inquiry lookup and index while suspended | 1 → 1 | 5 → 5 | `kyc/functions.ts:byInquiry`, schema's `by_resumed_inquiry` |
| Webhook receipts in app data | 0 → 1 | 0 → 3 | Two `identityResult` statements and schema's `identityEvents` table |
| Offering waiting orders when a non-machine driver is added | 1 → 1 | 1 → 1 | `dispatch/functions.ts:addDriver`'s offer loop |
| **Total** | **2 → 3** | **6 → 9** | These lines are subsets of the source totals, not added twice |

The 5 inquiry lines are the four-line fallback query plus its one-line index. Receipt arguments already existed in v3 and are not counted as new receipt overhead. The measurement script recounts these exact fragments too. v2's README did not record per-scenario workaround LOC separately; its 48 shared workaround-file lines are preserved in the main table, not invented into a new baseline.

## What v4 improved

- **Guarded birth works.** Booking's REQUEST chooses held or waitlisted before insertion. There is no requested state, and creating held cannot bypass capacity checks. The real-backend concurrency checks still do not overbook.
- **Roles remove repeated admin and driver guards.** KYC's admin role owns suspension and appeal decisions. The customer's own subject protects booking and KYC user events. Dispatch's six driver events use one caller check rather than identity guards on seven branches. Dispatch creation and dispatcher's OFFER are now internal endpoints/server events. Its public driver validator cannot submit OFFER.
- **Links execute from declarations.** Booking's target lookup runs after the freeing booking is saved. The match's countdown and winner links cannot be forgotten by an effect. A child player/revision is born only through its parent's declared create, so an endpoint cannot bypass JOIN's capacity rule or EDIT's single-open-revision rule with a plain create.
- **Disagreement is explicit and durable.** Booking OFFER ignores refusal because a reduced capacity can make an offer impossible even when a hold lapses. Player LEAVE ignores the match's refusal because a player can leave a finished or missing match. Those are the only two link definitions using `onRefused: "ignore"`. Refusals are recorded in the sender's history. Other links keep rollback.
- **No-op steps no longer write the subject.** A mid-match PLAYER_LEFT with several players left is an accepted no-op, not a refusal. It adds history without changing the match row.
- **Whole-state effects close one v3 type hole.** `passHost` cannot return `{}` when used both for a stay and a move. The compiler requires waiting's host and kind. KYC's shared resume still accepts any target member statically, but v4 checks the selected branch's kind at runtime with WRONG_STATE instead of relabelling arbitrary data.
- **The component is gone.** Timers/history are ordinary indexed tables in this schema, with one explicit catalog and one timer mutation. Generated diagrams take the catalog, not a separate hand-maintained list of machine definitions.

## The two worst findings, re-checked

**The lobby's stuck winner stays fixed.** A plain `player.send` for the last LEAVE finishes the match and sends WON to the selected winner in the same transaction. The winner is `won`, not left `playing`. A separate fault-injection test makes the winner link return an empty target list, recreating v2's bad state. The forgotten winner can still LEAVE: the finished match's refusal is ignored and recorded on the player's history. A further test shows the limit: ignoring PLAYER_LEFT's own rejection does not swallow a downstream exception. If WON is refused by the named winner, the whole chain and the leave roll back. This is explicit atomicity, not recovery from an arbitrary buggy effect.

Evidence: `lobby/lobby.test.ts`, "a plain send can't skip the winner", "a match that refuses the news can't wedge the player", and the nested WON refusal test. An additional test proves a wrong-table link payload compiles but throws INVALID_EVENT and rolls back at runtime.

**A user still cannot approve themselves through the deployed KYC API.** The public endpoint accepts only user/admin role validators. IDENTITY_APPROVED and IDENTITY_DECLINED are server events, excluded from that validator; `kyc.send` also refuses them at runtime and in the types. `inspect` offers only the caller's role events. The same protection applies to the second-machine variant, and booking PAY remains provider-only.

There is a real regression in the strength of that claim: **a public mutation's ctx can now call `sendServer` in the types and at runtime.** v3 required a server-marked ctx. v4 relies on endpoint visibility and the lint rule to prevent an implementation mistake. This folder's check now runs that rule; the probes deliberately show that `sendServer(ctx, ...)` compiles. The current API is secure, but the library no longer makes the public/internal ctx distinction a type-level capability. Calling self-approval impossible for every possible v4 endpoint would be false.

Evidence: `kyc/kyc.test.ts`, "a user can't approve themselves", `kyc/parallel.test.ts`, `booking/booking.test.ts`, and `convex/scenarios.check.ts`.

## Missing pieces, ranked by spread across these scenarios

The frequency is distinct scenarios affected, not a count of bugs in production. KYC's two variants count as one scenario. The requested changes are proposals for the shared library; none is implemented there in this port.

| Rank | Gap and frequency | Concrete library change wanted |
| --- | --- | --- |
| 1 | **Receiver-typed links, 4/5.** Booking, lobby, publishing and dispatch all declare links. v4's `to` accepts any string and its payload is `Record<string, Value>`. The lobby probes accept a player's ID as a match target and a match's ID as the payload's player. v3's typed `send` rejected both. | Resolve each link against the catalog's receiver type: `Id<receiverTable>` targets and that receiver's exact payload. A separate `defineLinks(catalog, ...)` binding is fine if inference prevents inline definitions. Keep runtime validation too. |
| 2 | **Roles that depend on current state, 3/5.** Dispatch's driver is in state, the lobby's host is in state, and KYC's access machine should gate the user's role. CallerFn exposes only birth fields even for send/inspect. Dispatch narrows the runtime row's extra _id and fetches a typed row; lobby keeps isHost and parallel KYC repeats active on four user steps. | Give caller checks a typed current row/state/id for send and inspect, with an explicit birth case where they do not exist. This removes dispatch's extra read/narrowing and lets access rules live once on the user role. |
| 3 | **Refusal and lifecycle recovery, 3/5.** Booking expiry must survive an impossible offer; a player must survive a finished match refusing its leave; publishing needs a local missing-parent branch. A default rollback from a timer can fail on every rearm. | Keep rollback for invariants and explicit ignore for real disagreement. Add a declared rejection/recovery outcome for links and a structured failed-timer diagnostic with cause plus an operator abandon/recover operation. Add lifecycle links for remove, or refuse removal until declared child cleanup has run. Rearm alone is not recovery. |
| 4 | **Same-kind re-entry no longer restarts after timers, 2/5, three machines.** Dispatch and both KYC variants need fresh durations on a new offer/resend. Two regression tests show the old deadline survives a direct re-entry and no timer remains after a timer's self-transition. | Restore explicit `to: <same kind>` as re-entry, restarting after timers. Omitted to should stay put and preserve them. v5 is planned to do this; see the deadline decisions below. |
| 5 | **One sender per event, 2/5.** Publishing repeats DISCARD/POST_ARCHIVED; dispatch repeats OFFER/DRIVER_FREE for the same rule. | Allow one event contract to declare several permitted sender groups, each checked at delivery, so behavior can be written once. |
| 6 | **Start cannot create children, 2/5.** The lobby still needs empty then JOIN; publishing needs CREATE then EDIT before it can write the first revision's content. The calls are atomic in the endpoint, but the birth diagram does not express the complete operation. | After deciding all birth guards, allocate/insert the parent inside the transaction, then let its start effect use typed create with its id. Roll back everything on failure. Retain the all-starts-admitted guarantee for machines sharing a row. |
| 7 | **History states, 1/5.** KYC history-as-data has 7 SUSPEND edges, 7 guarded LIFT branches, 2 provider-result branches while suspended, 8 history-specific guards, 3 effects and a second index/query path. Removing groups grows its manifest from 10 to 16 suspension-related edges without changing the underlying seven targets. | At minimum pass the selected target to guards, cutting seven was_* guards to one. A typed remembered-state/history target could remove the rest, with an explicit timer policy and a way to query the remembered inquiry. The second-machine pattern is cheaper when its different timing policy is acceptable. |
| 8 | **Shared effects are not correlated with the chosen target, 1/5.** A resume effect returning rejected for all seven LIFT branches compiles. Runtime WRONG_STATE catches it and rolls back. | Expose a discriminated branch argument/return contract, or provide a typed history-restore helper. Keep the runtime kind check. |
| 9 | **State-dependent immutability of app fields, 1/5.** Publishing's endpoint rejects changing live content, but a guarded db patch can still edit it. | An opt-in invariant/field-write policy for fields like revision body/title, or a documented requirement to route those writes through machine events. Do not block ordinary location/counter data globally. |
| 10 | **Clock-dependent inspect is not reactive to time alone, 1/5.** Booking's NO_SHOW guard reads Date.now; its query does not wake merely because the slot starts. | Document the boundary and provide a next-time-to-recheck hint or an explicit scheduled readiness event. The mutation still checks the real clock. |

Not every missing feature needs adding. Nothing here requires native parallel regions, entry/exit hooks or services: two fields on a row, transition effects and scheduled actions remain workable. Retention and large fan-out still need operational policies; this port does not pretend to test unbounded graphs.

## The three deadlines, and what I would do on v5

`expiresAt: v.number()` is required in the shared email_unverified validator used by both KYC machines and in dispatch's offered validator. Each birth/resend/offer computes Date.now plus its duration, and the timer uses `at: "expiresAt"`. This is both a v4 workaround and useful state data for a countdown.

| Machine/state | Behavior kept | Could return to after on v5? | My preference |
| --- | --- | --- | --- |
| `kyc.email_unverified` | Resend gives a new 15 minutes. Suspending cancels expiry; LIFT restores the same token/resend count with a fresh 15-minute deadline. | **Yes.** Explicit self-target on RESEND would restart after; LIFT already enters from a different kind. The expiresAt field and its LIFT rewrite could then be removed. | **Keep at.** The UI can show exactly when the link expires, and the fresh-on-LIFT policy is explicit rather than implicit re-entry behavior. |
| `onboarding.email_unverified` | Resend gives a new 15 minutes. Suspension is a separate machine, so the existing deadline keeps running while suspended. | **Yes.** RESEND already has an explicit self-target. | **Keep at.** The token's deadline is useful data and remains visibly independent of access suspension. |
| `delivery.offered` | Every new driver gets a full 30 seconds, whether reached by timeout or decline. | **Yes.** Both next-driver branches have explicit to offered; each should re-enter on v5. | **Keep at.** The driver sees the exact offer deadline. Use after only if that countdown never needs displaying. |

An at field that does not change should keep its deadline; restoring after re-entry must not accidentally turn at into a relative duration. No separate scheduler jobs or writes to machineTimers were added as workarounds.

## New problems and costs v4 introduces

1. **The after re-entry regression is real.** An explicit same-kind target preserves the old after deadline. When the timer itself self-transitions, fire deletes its timer and syncTimers arms no replacement. Dispatch would get stuck on driver two, and a KYC resend would expire at the old time. The ports use at deadlines; `convex/timer-regression.test.ts` retains two unpatched reproductions that will need updating when the library fixes this.
2. **Default refusal rollback can turn a timer into permanent failed work.** Publishing's fault-injection test disables its missing-parent fallback, removes the parent and lets PUBLISH_DUE fire. The revision stays scheduled, the timer row survives, and inspect reports job failed. Rearming fails again, manual PUBLISH fails and scheduled does not accept DISCARD. Restore the local fallback and rearm, and it discards safely. Booking's reduced-capacity test shows why its ignore setting is necessary: expiry succeeds while the offer refusal is recorded. Ignoring publishing's notification instead would falsely mark an orphan published.
3. **Ignore is narrow.** It covers a target's returned rejection, not a malformed payload, a thrown effect, link-depth/budget failure or a downstream link's refusal. The lobby test proves a refused WON rolls the leaver back despite ignore on PLAYER_LEFT. That may be the right atomic contract, but it needs to be unmistakable in API docs and timer diagnostics.
4. **Some compile-time safety moved to runtime or lint.** Receiver payload/target typing regressed; sendServer no longer needs an internal ctx. Valid server endpoints still protect clients, and the standalone lint check is now essential. The shared resume return-type gap remains, though v4's runtime check is better than v3's relabelling.
5. **Birth is more constrained.** A start cannot create child rows, and callers are typed only for birth fields. This leaves endpoint bootstrap code and the dispatch role adapter despite the cleaner start API. `created[].id` also remains a plain string, so lobby/publishing still cast their created IDs after checking the machine name.
6. **Deleted receipts become app work.** KYC now owns an indexed identityEvents table and transactional duplicate check/insert. That is appropriate provider-boundary work, but it adds a real third outside-machine pattern. There is no library-provided retention policy for those receipts.
7. **Removing groups makes graphs noisier, and history is always written.** KYC has seven SUSPEND arrows; object spread avoids copying its source body but does not restore grouped diagrams. Even no-op accepted steps now append history. This folder has no history retention job, and the library has no retention helper. Unbounded history is a storage/operations cost, not counted as a code reduction.

The pre-existing sample limits remain explicit: lobby scans/fan-out stop at 100 players, publishing bounds revision queries, dispatch looks at the first 20 waiting deliveries and never resets passedOn. Those are demo policies/limits, not fixes credited to v4. The real concurrency test covers booking; convex-test serializes mutations, so unit tests alone do not prove concurrent driver assignment.

## Checks and evidence

- `npm run check`: both TypeScript projects pass; **72 tests in 7 files** pass; the local machine lint rules pass; generated README/docs diagrams match the catalog and every link/create passes checkLinks. This is the folder's own check, run from this folder.
- `npm run check:probes`: all **29** expected-error directives were removed independently in a temporary copy, and each produced the intended compiler error. The original file stays untouched. Known compiling gaps are deliberately written without directives: shared resume targets, wrong receiver IDs/payloads and sendServer on a public ctx. Runtime tests cover the first two failure paths.
- `npm run measure`: reproduces all v3/v4 raw and normalized counts and the outside-workaround fragments above. It uses the pinned v3 commit, verified against HEAD at task start, and never reads the other scenario folder.
- `npm run diagrams`: regenerated all nine state diagrams and the linked views with the root's unchanged `convex/lib/mermaid.ts`.
- `CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3260 --local-site-port 3261`: local codegen/deployment succeeded. The backend was stopped after the following checks.
- `npx tsx scripts/concurrency.ts 40 3`: **3 held, 37 waitlisted, 0 other** in 221 ms; **3 concurrent cancels, 3 offered, 34 waiting**.
- `npx tsx scripts/concurrency.ts 100 10`: **10 held, 90 waitlisted, 0 other** in 520 ms; **10 concurrent cancels, 10 offered, 80 waiting**. The script uses separate clients with local test identities, reads the local admin key without printing it, and refuses non-local targets. These timings describe these runs only.
- `git diff --check -- scenarios-b/`: no whitespace errors. No library edits, other-path git mutations or commits were made.

## Generated scenario diagrams

These blocks are replaced by `npm run diagrams`, using `machines.manifests` and `convex/lib/mermaid.ts`. The complete linked views are in [docs/diagrams.md](docs/diagrams.md). Targets found by a query can be empty, so a declared link in a diagram does not guarantee a runtime delivery. The lobby fault-injection test deliberately demonstrates that limit.

### 6. Booking

A guarded start chooses a hold or the waitlist. Timers release holds/offers, and a declared link offers the place to the first waiting booking. Capacity remains a transactional indexed count.

<!-- diagram booking -->
```mermaid
stateDiagram-v2
  direction LR
  state "Held" as held
  state "Waitlisted" as waitlisted
  waitlisted : joinedAt
  state "Offered a place" as offered
  offered : offeredAt
  state "Confirmed" as confirmed
  confirmed : paymentId, paid
  state "Checked in" as checked_in
  checked_in : paymentId, checkedInAt
  state "Completed" as completed
  completed : paymentId, completedAt
  state "No-show" as no_show
  no_show : paymentId, markedAt
  state "Cancelled" as cancelled
  cancelled : refunded, cancelledAt
  state "Expired" as expired
  expired : lapsed
  [*] --> held : REQUEST (customer) [placeFree, nobodyWaiting]
  [*] --> waitlisted : REQUEST (customer) / joinWaitlist
  held --> confirmed : PAY (server) / confirm
  held --> expired : HOLD_LAPSED after 10 minutes / lapse, sends OFFER to booking (a refusal is ignored)
  held --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (a refusal is ignored)
  waitlisted --> offered : OFFER from booking [placeFree, firstInLine] / offerPlace
  waitlisted --> cancelled : CANCEL (customer) / cancel
  offered --> confirmed : PAY (server) / confirm
  offered --> expired : OFFER_LAPSED after 15 minutes / lapse, sends OFFER to booking (a refusal is ignored)
  offered --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (a refusal is ignored)
  confirmed --> checked_in : CHECK_IN (desk) / checkIn
  confirmed --> no_show : NO_SHOW (desk) [slotStarted] / markNoShow
  confirmed --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (a refusal is ignored)
  checked_in --> completed : COMPLETE (desk) / complete
  completed --> [*]
  no_show --> [*]
  cancelled --> [*]
  expired --> [*]
```
<!-- /diagram -->

### 7. Lobby and match

The parent owns admission, host handover, countdown and winner selection. Player machines handle readiness/leave/win. Starting and naming a winner are atomic declared links.

<!-- diagram match -->
```mermaid
stateDiagram-v2
  direction LR
  state "Empty" as empty
  state "Waiting for players" as waiting
  waiting : host
  state "Counting down" as countdown
  countdown : host
  state "In progress" as in_progress
  in_progress : startedAt
  state "Finished" as finished
  finished : winner, finishedAt
  state "Abandoned" as abandoned
  abandoned : abandonedAt
  [*] --> empty : CREATE (anyone)
  empty --> waiting : JOIN (anyone) / seatHost, creates a player
  waiting --> waiting : JOIN (anyone) [hasRoom] / seatPlayer, creates a player
  waiting --> countdown : START (anyone) [isHost, enoughPlayers, everyoneReady] / startCountdown
  waiting --> abandoned : PLAYER_LEFT from player [nobodyLeft] / abandon
  waiting --> waiting : PLAYER_LEFT from player / passHost
  countdown --> in_progress : GO after 10 seconds / startMatch, sends MATCH_STARTED to player
  countdown --> abandoned : PLAYER_LEFT from player [nobodyLeft] / abandon
  countdown --> waiting : PLAYER_LEFT from player / passHost
  in_progress --> finished : PLAYER_LEFT from player [oneLeft] / finish, sends WON to player
  in_progress --> in_progress : PLAYER_LEFT from player
  finished --> [*]
  abandoned --> [*]
```
<!-- /diagram -->

<!-- diagram player -->
```mermaid
stateDiagram-v2
  direction LR
  state "Joined" as joined
  state "Ready" as ready
  state "Playing" as playing
  state "Won" as won
  won : wonAt
  state "Left" as left
  left : leftAt
  [*] --> joined : SEAT from match
  joined --> ready : READY (anyone)
  joined --> left : LEAVE (anyone) / leave, sends PLAYER_LEFT to match (a refusal is ignored)
  ready --> playing : MATCH_STARTED from match
  ready --> left : LEAVE (anyone) / leave, sends PLAYER_LEFT to match (a refusal is ignored)
  playing --> won : WON from match / win
  playing --> left : LEAVE (anyone) / leave, sends PLAYER_LEFT to match (a refusal is ignored)
  won --> [*]
  left --> [*]
```
<!-- /diagram -->

### 8. Publishing

Posts own their live revision. Revisions own review and publication deadlines. Archive withdraws open revisions; an orphan's due timer discards it instead of trying to publish forever.

<!-- diagram post -->
```mermaid
stateDiagram-v2
  direction LR
  state "Never published" as draft
  state "Published" as published
  published : live, publishedAt
  state "Unpublished" as unpublished
  unpublished : lastLive, unpublishedAt
  state "Archived" as archived
  archived : archivedAt
  [*] --> draft : CREATE (anyone)
  draft --> published : REVISION_PUBLISHED from revision / goLive
  draft --> draft : EDIT (anyone) [noOpenRevision] / startOver, creates a revision
  draft --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision
  published --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision
  published --> published : EDIT (anyone) [noOpenRevision] / openRevision, creates a revision
  published --> unpublished : UNPUBLISH (anyone) / unpublish
  published --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision
  unpublished --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision
  unpublished --> published : REPUBLISH (anyone) / republish
  unpublished --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision
  archived --> [*]
```
<!-- /diagram -->

<!-- diagram revision -->
```mermaid
stateDiagram-v2
  direction LR
  state "Draft" as draft
  state "In review" as in_review
  in_review : submittedAt
  state "Scheduled" as scheduled
  scheduled : publishAt
  state "Published" as published
  published : publishedAt
  state "Superseded" as superseded
  superseded : publishedAt, supersededAt
  state "Discarded" as discarded
  discarded : discardedAt
  [*] --> draft : OPEN from post
  draft --> in_review : SUBMIT (anyone) / submit
  draft --> discarded : DISCARD (anyone) / discard
  draft --> discarded : POST_ARCHIVED from post / discard
  in_review --> draft : REQUEST_CHANGES (anyone)
  in_review --> published : PUBLISH (anyone) / publish, sends REVISION_PUBLISHED to post
  in_review --> scheduled : SCHEDULE (anyone) [inFuture] / schedule
  in_review --> discarded : POST_ARCHIVED from post / discard
  scheduled --> scheduled : SCHEDULE (anyone) [inFuture] / schedule
  scheduled --> in_review : UNSCHEDULE (anyone) / submit
  scheduled --> published : PUBLISH (anyone) / publish, sends REVISION_PUBLISHED to post
  scheduled --> published : PUBLISH_DUE at publishAt [postOpen] / publish, sends REVISION_PUBLISHED to post
  scheduled --> discarded : PUBLISH_DUE at publishAt / discard
  scheduled --> discarded : POST_ARCHIVED from post / discard
  published --> superseded : SUPERSEDED from post / supersede
  superseded --> [*]
  discarded --> [*]
```
<!-- /diagram -->

### 9. KYC, history as data

Suspension keeps a remembered state, including a provider result that arrives meanwhile. LIFT has seven guarded targets. Email-link deadlines are renewed on restore to preserve v3's policy.

<!-- diagram kyc -->
```mermaid
stateDiagram-v2
  direction LR
  state "Email not verified" as email_unverified
  email_unverified : token, resends, expiresAt
  state "Link expired" as link_expired
  link_expired : resends
  state "Email verified" as email_verified
  email_verified : verifiedAt
  state "Identity check pending" as identity_pending
  identity_pending : inquiryId
  state "Verified" as verified
  verified : inquiryId, verifiedAt
  state "Rejected" as rejected
  rejected : inquiryId, reason, appealed
  state "Appeal" as appeal
  appeal : inquiryId, reason, message
  state "Suspended" as suspended
  suspended : reason, suspendedAt, resume
  [*] --> email_unverified : SIGN_UP (user) / sendFirstLink
  email_unverified --> email_verified : VERIFY_EMAIL (user) [tokenMatches] / verifyEmail
  email_unverified --> email_unverified : RESEND (user) [canResend] / sendLink
  email_unverified --> link_expired : LINK_EXPIRED at expiresAt / expireLink
  email_unverified --> suspended : SUSPEND (admin) / suspend
  link_expired --> email_unverified : RESEND (user) [canResend] / sendLink
  link_expired --> suspended : SUSPEND (admin) / suspend
  email_verified --> identity_pending : START_IDENTITY (user) / startIdentity
  email_verified --> suspended : SUSPEND (admin) / suspend
  identity_pending --> verified : IDENTITY_APPROVED (server) [sameInquiry] / approve
  identity_pending --> rejected : IDENTITY_DECLINED (server) [sameInquiry] / decline
  identity_pending --> suspended : SUSPEND (admin) / suspend
  verified --> suspended : SUSPEND (admin) / suspend
  rejected --> appeal : APPEAL (user) [canAppeal] / appeal
  rejected --> suspended : SUSPEND (admin) / suspend
  appeal --> verified : UPHOLD_APPEAL (admin) / upholdAppeal
  appeal --> rejected : DENY_APPEAL (admin) / denyAppeal
  appeal --> suspended : SUSPEND (admin) / suspend
  suspended --> email_unverified : LIFT (admin) [was_email_unverified] / resume
  suspended --> link_expired : LIFT (admin) [was_link_expired] / resume
  suspended --> email_verified : LIFT (admin) [was_email_verified] / resume
  suspended --> identity_pending : LIFT (admin) [was_identity_pending] / resume
  suspended --> verified : LIFT (admin) [was_verified] / resume
  suspended --> rejected : LIFT (admin) [was_rejected] / resume
  suspended --> appeal : LIFT (admin) [was_appeal] / resume
  suspended --> suspended : IDENTITY_APPROVED (server) [resumesPending] / resultMeanwhile
  suspended --> suspended : IDENTITY_DECLINED (server) [resumesPending] / resultMeanwhile
```
<!-- /diagram -->

### 9. KYC, a second machine

Access suspension leaves onboarding in place. Its deadline continues while suspended, and the provider's result lands without special suspended branches. Four user transitions explicitly check active.

<!-- diagram onboarding -->
```mermaid
stateDiagram-v2
  direction LR
  state "Email not verified" as email_unverified
  email_unverified : token, resends, expiresAt
  state "Link expired" as link_expired
  link_expired : resends
  state "Email verified" as email_verified
  email_verified : verifiedAt
  state "Identity check pending" as identity_pending
  identity_pending : inquiryId
  state "Verified" as verified
  verified : inquiryId, verifiedAt
  state "Rejected" as rejected
  rejected : inquiryId, reason, appealed
  [*] --> email_unverified : SIGN_UP (user) / sendFirstLink
  email_unverified --> email_verified : VERIFY_EMAIL (user) [active, tokenMatches] / verifyEmail
  email_unverified --> email_unverified : RESEND (user) [active, canResend] / sendLink
  email_unverified --> link_expired : LINK_EXPIRED at expiresAt / expireLink
  link_expired --> email_unverified : RESEND (user) [active, canResend] / sendLink
  email_verified --> identity_pending : START_IDENTITY (user) [active] / startIdentity
  identity_pending --> verified : IDENTITY_APPROVED (server) [sameInquiry] / approve
  identity_pending --> rejected : IDENTITY_DECLINED (server) [sameInquiry] / decline
  verified --> [*]
  rejected --> [*]
```
<!-- /diagram -->

<!-- diagram access -->
```mermaid
stateDiagram-v2
  direction LR
  state "Active" as active
  state "Suspended" as suspended
  suspended : reason, suspendedAt
  [*] --> active : SIGN_UP (user)
  active --> suspended : SUSPEND (admin) / suspend
  suspended --> active : LIFT (admin)
```
<!-- /diagram -->

### 10. Dispatch

Offers choose one available driver transactionally. Each driver gets its own deadline. Position pings update driverLocations, never delivery state, and only the current trip's driver may send them. Expected-state checks survive those pings.

<!-- diagram delivery -->
```mermaid
stateDiagram-v2
  direction LR
  state "Ready for pickup" as ready_for_pickup
  ready_for_pickup : passedOn
  state "Offered to a driver" as offered
  offered : expiresAt, driver, passedOn
  state "Assigned" as assigned
  assigned : driver
  state "Picked up" as picked_up
  picked_up : driver, pickedUpAt
  state "Delivered" as delivered
  delivered : driver, deliveredAt
  state "Delivery failed" as failed_delivery
  failed_delivery : driver, reason
  state "Returned" as returned
  returned : returnedAt
  [*] --> ready_for_pickup : CREATE (server) / ready
  ready_for_pickup --> offered : OFFER (server) [driverFree] / offerToNext
  ready_for_pickup --> offered : DRIVER_FREE from delivery [driverFree] / offerToNext
  offered --> assigned : ACCEPT (driver) / assign
  offered --> offered : DECLINE (driver) [driverFree] / offerToNext
  offered --> ready_for_pickup : DECLINE (driver) / passOn
  offered --> offered : NO_ANSWER at expiresAt [driverFree] / offerToNext
  offered --> ready_for_pickup : NO_ANSWER at expiresAt / passOn
  assigned --> picked_up : PICK_UP (driver) / pickUp
  picked_up --> delivered : DELIVER (driver) / deliver, sends DRIVER_FREE to delivery
  picked_up --> failed_delivery : FAIL (driver) / fail
  failed_delivery --> returned : RETURN (driver) / giveBack, sends DRIVER_FREE to delivery
  delivered --> [*]
  returned --> [*]
```
<!-- /diagram -->
