# Scenarios B on v5: stronger boundaries, more application plumbing

I ported all five scenarios to the root's unchanged v5 library. All lifecycle tests still pass. v5 fixes the public/internal capability regression, both after-timer regressions, the lack of history controls, and several validation holes. It does **not** reduce these scenarios' code: machine files plus endpoints grow from **1,158 to 1,189 code lines**. The same TypeScript printer gives **1,079 to 1,110**. Outside-machine workarounds grow from **3 to 5**, because removing created IDs from results makes two endpoints query their new children.

Booking fits as is. Lobby, publishing, both KYC variants and dispatch fit with explicit patterns. Nothing here is a rejected fit, but calling v5 simpler for these applications would overstate it. The gain is safer execution and clearer contracts, not smaller application code.

All changes are inside `scenarios-b/`, uncommitted. I did not change the library, the application schema, the three countdown fields, or the other scenario folder. The local backend was stopped after verification.

## v2 → v3 → v4 → v5

A machine total includes its states and machine files. KYC's shared `states.ts` is counted once under history; the second-machine row is incremental `parallel.ts`, with a smaller onboarding story without appeals. Its different suspension timing makes it an alternative, not a feature-equivalent replacement.

| Scenario | Machine code lines, v2 → v3 → v4 → v5 | Endpoint code lines, v2 → v3 → v4 → v5 | Outside-machine workarounds, v2 → v3 → v4 → v5 | v5 verdict |
| --- | --- | --- | --- | --- |
| 6. Booking | 169 → 145 → 145 → **149** | 30 → 29 → 29 → **29** | 2 → 0 → 0 → **0** | **Fits as is** |
| 7. Lobby and match | 205 → 169 → 175 → **181** | 48 → 41 → 42 → **41** | 4 → 0 → 0 → **1** | **Fits with a pattern**: recover JOIN's child ID by index |
| 8. Publishing | 251 → 192 → 193 → **202** | 39 → 44 → 44 → **44** | 2 → 0 → 0 → **1** | **Fits with a pattern**: orphan fallback and child-ID lookup |
| 9. KYC, history as data | 290 → 202 → 197 → **203** | 53 → 47 → 50 → **50** | 4 → 1 → 2 → **2** | **Fits with a pattern**: explicit remembered state and webhook receipts |
| 9. KYC, second machine | 97 → 89 → 94 → **98** | Shared endpoint file | 0 → 0 → 0 → **0** | **Fits with a pattern**: access checks on four user steps |
| 10. Delivery dispatch | 155 → 149 → 140 → **143** | 69 → 43 → 49 → **49** | 3 → 1 → 1 → **1** | **Fits with a pattern**: driver-role state read and non-machine arrival loop |
| Shared workaround files | 48 → 0 → 0 → **0** | | | |
| **Total** | **1,215 → 946 → 944 → 976** | **239 → 204 → 214 → 213** | **15 → 2 → 3 → 5** | All five stories remain expressible |

| Scenario | v2 verdict | v3 verdict | v4 verdict | v5 verdict |
| --- | --- | --- | --- | --- |
| Booking | Fits with a pattern | Fits, with requested state | Fits as is | Fits as is |
| Lobby | Fits with a fragile pattern | Fits | Fits as is | Fits with a child-ID lookup pattern |
| Publishing | Fits with a pattern | Fits | Fits with orphan fallback | Fits with fallback plus child-ID lookup |
| KYC, history | Fits with an expensive pattern | Fits with a cheaper pattern | Fits with manual history | Fits with the same history pattern |
| KYC, second machine | Fits with a pattern | Fits with a pattern | Fits with access guards | Fits with the same guards |
| Dispatch | Fits with a pattern; position does not fit | Fits with position on its own table | Fits with a row-aware role | Fits with an ID-based role read; position stays separate |

### Counting honestly

`npm run measure` reads the pinned **v4 commit `8442a6436391127fb9464b791d15c261ef653053`**, HEAD before this port, and the corresponding working files. There were no existing changes in `scenarios-b/` at task start. It preserves v4's file sets and excludes blanks and comment-only lines; imports, braces and types count. The v2 and v3 figures are carried forward from v4's README, not newly executed versions. v4 is re-counted, not run against its incompatible v5 library. These are source and correctness comparisons, not a v4/v5 latency benchmark.

Tests, generated code, tooling, schema, shared builders/catalog and the library are outside the main totals. Shared schema/catalog/builders are **79/20/8 lines in v4**, **79/23/8 in v5**. Including them gives **1,265 → 1,299**, an increase of 34. No application schema or index was added for the port. The library's own table/index changes arrive through the existing `...machineTables` import.

| Machine files plus endpoints through the same TypeScript printer | v4 | v5 | Change |
| --- | ---: | ---: | ---: |
| Booking | 158 | 162 | +4 |
| Lobby | 195 | 199 | +4 |
| Publishing | 217 | 226 | +9 |
| KYC, history | 234 | 240 | +6 |
| KYC, second machine | 90 | 96 | +6 |
| Dispatch | 185 | 187 | +2 |
| **Total** | **1,079** | **1,110** | **+31** |

The printer is the same as v4's, including its preservation of some multiline object layout. It is a formatting cross-check, not a token count or a claim of perfectly canonical formatting. Event labels now live in maps, including readable wrapped maps, so neither count should be sold as pure semantic complexity.

The outside-machine convention is unchanged: ordinary auth, data queries and the position table are not workarounds; create followed by a step is not itself counted. The two new child queries are counted because they replace information v4's step result supplied. They remain inside the same transaction and use existing indexes, without casts. Each assumes the declared step creates exactly one child and returns its newest indexed row. This is not a generic solution for multiple child types or fan-out creation.

| Outside-machine fragment | Count, v4 → v5 | Code lines, v4 → v5 | Evidence |
| --- | --- | --- | --- |
| Recover the player JOIN created | 0 → 1 | 0 → 3 | `lobby/functions.ts:newPlayer`, by_match |
| Recover the revision EDIT created | 0 → 1 | 0 → 3 | `publishing/functions.ts:started`, by_post |
| Suspended inquiry's second lookup and index | 1 → 1 | 5 → 5 | `kyc/functions.ts:byInquiry`, by_resumed_inquiry |
| Provider receipts in app data | 1 → 1 | 3 → 3 | identityResult's two statements and identityEvents table |
| Offer waiting orders on a non-machine driver's arrival | 1 → 1 | 1 → 1 | `dispatch/functions.ts:addDriver` |
| **Total** | **3 → 5** | **9 → 15** | Fragments are subsets, not added to source totals again |

The old string-ID extraction helpers disappeared while new typed lookup helpers appeared. Consequently endpoint LOC falls by one overall even though there are two additional database reads/patterns. v2's README did not give per-scenario workaround LOC; its 48 shared-file lines are preserved rather than inventing a baseline.

## The two worst findings, re-checked

**The lobby's stuck winner stays fixed.** Both the public LEAVE endpoint and a plain `player.send` finish the match and deliver WON atomically. The winner is `won`. If an injected empty WON target recreates v2's stale `playing` winner, she can still LEAVE: the finished match refuses PLAYER_LEFT, the player ignores that refusal, and a `kind: "ignored"` history row records why. A downstream WON refusal still rolls the whole leave back. A public mutation that catches that exception now also rolls back its partial player write and subsequent name edit.

Evidence in `convex/lobby/lobby.test.ts`: "a plain send can't skip the winner", "a match that refuses the news can't wedge the player", the nested WON refusal, and "catching a machine error in a public mutation cannot commit a partial leave". The host is now a role using `{ id, row }`'s ID, and a guest no longer gets START in inspect. No winner follow-up dispatcher exists outside the machine.

**KYC self-approval is blocked, including the v4 public-mutation caveat.** Both KYC variants reject a user's provider event. The deployed public validator excludes it, the compiler refuses an unbranded ctx, and deliberate mistaken public mutations in `writes.fixture.ts` still throw `INTERNAL_ONLY` after a cast hides the type error. Both users remain identity_pending. An internal identityResult endpoint can approve them, but internal code still cannot send an admin's SUSPEND without passing the admin role check.

Evidence: `convex/kyc/kyc.test.ts`, "a user can't approve themselves" and "the internal brand never bypasses an admin's role check"; `convex/kyc/parallel.test.ts`, "the user's own steps are refused"; `convex/scenarios.check.ts`. The fixtures execute the actual public builder, not just `t.run`. The `internalCtx` helper is only used for legitimate direct library tests. Booking PAY has the same public/internal protection. v4's reliance on a lexical sendServer lint rule is gone.

## Refusal policies, chosen per link

| Link | Policy | Why |
| --- | --- | --- |
| booking → booking OFFER | ignore | Cancelling/expiring frees its place even if lowered capacity refuses the next offer. Both timer branches must complete. |
| match → player MATCH_STARTED | ignore | GO is a timer. Targets are filtered to ready players; an unexpected disagreement is diagnostic and cannot undo GO. |
| match → player WON | rollback | Finishing and naming the winner must agree. This path is not reachable from GO's link chain. |
| player → match PLAYER_LEFT | ignore | A player can leave a finished or missing match. Downstream exceptions still fail the transaction. |
| post → revision POST_ARCHIVED | ignore | Archive is authoritative; an already-ended or missing child cannot undo it. |
| post → revision SUPERSEDED | ignore | A scheduled publish reaches this link through post. v5 requires ignore transitively, including when the same post transition was reached manually. |
| revision → post REVISION_PUBLISHED, manual PUBLISH | rollback | A manually published revision needs its post to accept it. |
| revision → post REVISION_PUBLISHED, PUBLISH_DUE | ignore | A timer cannot roll back on refusal. Keep postOpen plus the discard fallback; otherwise an orphan can be called published. |
| delivery → delivery DRIVER_FREE | ignore | Completing/returning a delivery is its own fact. Refusal by another waiting order must not undo it. |

The orphan test now uses **forced internal purge**, because a live post cannot be purged normally. The normal missing-parent path still discards its scheduled child. A separate fault-injection test forces postOpen true: the orphan becomes published, the timer is spent, and the ignored notification is recorded. v5 prevents the v4 permanent failed-refusal timer by rejecting rollback policies, but it has not made this invariant automatic. The fallback is still essential.

## v4's ten gaps, re-tested one by one

| v4 gap | v5 finding | Test or probe |
| --- | --- | --- |
| 1. Receiver-typed links | **Partly fixed.** Wrong-table targets now throw LINK_TARGET rather than behaving like a missing receiver. Targets/payloads still compile without receiver types. | lobby's "wrong-table link target" and "wrong payload" tests; scenarios.check's compiling wrongTarget |
| 2. State-dependent roles | **Partly fixed.** Typed id removes dispatch's _id narrowing/normalization and permits a host role. row still has only birth fields in its type, so dispatch and host re-read it; KYC retains four active guards. | dispatch's inspect/other-driver test; lobby's host/guest inspect test; parallel KYC's suspended-user tests |
| 3. Refusal and lifecycle recovery | **Partly fixed.** Policies are required, timer-chain rollback is rejected, overdueTimers exposes failed jobs. No parent/child purge cascade or declared recovery target. The orphan fallback remains. | booking's reduced-capacity expiry; lobby's nested refusal; publishing's forced-purge/fallback/fault-injection and thrown-effect/rearm tests; timer-chain catalog test |
| 4. Same-kind after re-entry | **Fixed.** Explicit self-target restarts after. A fired stay-put after re-arms. Refused timers are spent and recorded, even with history off. | all three timer semantics tests in convex/timer-regression.test.ts |
| 5. One sender per event | **Remains.** DISCARD/POST_ARCHIVED and OFFER/DRIVER_FREE remain separate names. | timer-regression's "event still cannot have two sender groups" definition test; generated revision/delivery diagrams |
| 6. Start cannot create children | **Remains, stricter.** Starts cannot send either. Lobby creates empty then JOIN; publishing creates then EDIT then writes the draft. All are one transaction. | scenarios.check's start-create negative probe; lobby child-ID and publishing first-revision tests |
| 7. History states | **Remains.** Seven SUSPEND edges from an as-const fragment; seven LIFT branches; two meanwhile provider branches; eight history guards; second inquiry lookup/index. | kyc's "history pattern's size", suspended-provider and restore/deadline tests |
| 8. Shared effect/target correlation | **Remains.** resumeAnything compiles for seven targets; a wrong selected kind throws WRONG_STATE and rolls back. Cross-state spread fields now fail compilation, a separate improvement. | compiling resumeAnything, leakedDeadline negative probe, KYC wrong-branch test |
| 9. State-dependent app-field immutability | **Remains.** The edit endpoint refuses live edits, but another guarded mutation can still patch published body. | publishing's "refuses a reschedule ... but not an edit to live content" test and compiling publishingShortcuts |
| 10. Clock-only inspect reactivity | **Remains, live-tested.** After a slot starts, the real subscription still has its original NO_SHOW=false result; the desk's mutation succeeds using the current clock. | scripts/clock-inspect.ts against the local backend, plus booking's no-show guard test |

`inspect` also now hides start-only events, validates supplied payloads, and runs guards that do not need payloads. KYC's VERIFY_EMAIL is needs_input without a token, RESEND is answered, and an invalid numeric token is INVALID_EVENT. Booking REQUEST and KYC SIGN_UP are absent from row inspectors. Birth endpoints use optional startEvents validators with the original fixed event as default, preserving existing callers.

## v4's seven new problems, re-tested

| v4 problem | v5 result and evidence |
| --- | --- |
| 1. after re-entry regression | **Fixed**, timer-regression's self-target and stay-put assertions. The scenario countdown deadlines are deliberately retained. |
| 2. Default rollback wedged timers | **Fixed for returned refusals by prohibiting that policy**, including downstream links. Publishing no longer has the old rollback reproduction; it now proves the orphan fallback and the ignored-link tradeoff. A thrown effect still fails, retains its timer and appears in overdueTimers; restore the effect and rearm successfully. |
| 3. Ignore is narrow | **Remains.** The nested WON test still rolls back on downstream refusal, the payload test throws INVALID_EVENT, and the target test throws LINK_TARGET. No broad exception swallowing was added. |
| 4. Safety moved to runtime/lint | **Partly fixed.** Public server sends are type/runtime errors again; targets have runtime table checks. Receiver contracts and shared target correlation remain runtime-only. |
| 5. Constrained birth and caller rows; string created IDs | **Mixed.** Birth restrictions remain; callers gain a typed id but not typed live state. Untyped created IDs disappear by removing them entirely, which introduces the two counted lookup patterns. |
| 6. Provider receipts became app work | **Remains.** identityEvents and transactional lookup/insert still handle duplicate webhooks. The duplicate test passes. No receipt retention helper was added locally. |
| 7. Groups gone; history always written without pruning | **Partly fixed.** as-const fragments share source but expanded diagrams still have seven suspension edges. history:false disables unused step logs; pruneHistory works. Publishing's history/prune test and timer-refusal/purge diagnostics prove the controls. |

Step logs remain on for booking, match, player and revision because their existing tests explicitly read the audit trail. They are off for post, kyc, onboarding, access and delivery, whose lifecycle tests do not need those logs. Refused/ignored/purged diagnostics remain on. The internal prune endpoint is available; no retention schedule or policy is invented by this port.

## Still missing, ranked by spread

Frequency counts distinct scenarios, with both KYC variants counted once. Ties preserve the earlier ranking where possible. These are proposed library changes, not changes made here.

| Rank | Remaining gap and frequency | Library change needed |
| --- | --- | --- |
| 1 | **Receiver contracts, 4/5:** all linking scenarios still lose receiver payload/ID types. Runtime validation is better, but the compiler accepts the mistakes. | Bind targets to Id<receiverTable> and payload to the exact receiver event, via a catalog-aware defineLinks if inline inference cannot do it. Keep runtime checks. |
| 2 | **Typed current rows in roles, 3/5:** dispatch and lobby fetch their state by id; KYC checks access on four transitions. | Make caller args a discriminated birth/live union: birth fields with id absent, or full typed row/state with id present. |
| 3 | **Lifecycle/refusal recovery, 3/5:** reduced-capacity offers, missing/ended matches, orphan publishing still require deliberate policies. Thrown timer effects need operator diagnosis/retry. | Declare a receiver-refusal outcome or recovery transition, including a timer-safe fallback, and lifecycle cleanup or a child-aware purge precondition. Add structured failure causes and abandon/recover support alongside rearm. |
| 4 | **Several senders for one event, 2/5:** publishing and dispatch repeat the same behavior under different names. | Allow a single event contract to name several permitted sender groups, checked at delivery. |
| 5 | **Birth with children, 2/5:** lobby and publishing still bootstrap after birth. | Decide all starts first, insert/allocate the parent, then allow typed child creation with its id, keeping atomic rollback and sibling-machine admission. |
| 6 | **Child IDs/results, 2/5, new:** clients need the player/revision a step created. | An optional typed effect result or typed created-ID return contract. A history lookup is not an adequate replacement for returning a newly created child to its caller. |
| 7 | **History targets, 1/5:** seven restore guards/targets and the suspended inquiry path remain. | At minimum pass the selected target to guards. A typed remembered-state target/helper needs an explicit timer policy and queryable remembered identity. |
| 8 | **Effect/target correlation, 1/5:** shared resume can return the wrong union member statically. | Discriminate branch args and return contracts, or supply a typed restore helper; retain runtime kind validation. |
| 9 | **App-field immutability, 1/5:** live revision content can be changed outside its endpoint. | Opt-in state-dependent field policies/invariants, or a documented requirement to route immutable content through machine events. |
| 10 | **Clock-only readiness, 1/5:** inspect cannot wake itself when a guard's clock boundary passes. | Document the limit and return a recheckAt hint, or model a scheduled readiness event explicitly. |
| 11 | **Provider receipt operations, 1/5:** KYC owns deduplication and unbounded receipts. | Optional provider-boundary receipt/retention helpers. Ordinary transactional app data remains a reasonable alternative. |

No scenario needs native parallel regions, entry/exit hooks or service invocation. The second KYC machine, transition effects and scheduled actions remain usable patterns. Lobby's 100-player limit, bounded revision scans, dispatch's first-20 waiting scan and never-reset passedOn are unchanged demo policies. Unit tests do not prove concurrent driver assignment, and this port does not claim they do.

## Costs and new problems in v5

**Removing created results costs these applications something real.** Two endpoints now do indexed reads to recover a child ID, adding two outside-machine patterns and six counted fragment lines. The public endpoint responses still return playerId/revisionId. Source LOC alone hides the extra read because the old casts and result extraction went away.

**Mandatory ignore in timer chains weakens some atomic invariants.** The normal scheduled-publish fallback is safe. With its guard deliberately broken, v5 records an ignored missing-parent notification and leaves a revision published without a post. It prevents a permanent refusal wedge, but does not pick a correct recovery state. SUPERSEDED also has to ignore because the same post transition is reachable from a timer. The GO fan-out similarly cannot roll back a player's returned refusal. Those are explicit application responsibilities, not universal correctness wins.

**One event label loses branch-specific wording.** Booking REQUEST can no longer say "Hold a place" versus "Join the waitlist", and revision SCHEDULE has one label for scheduling/rescheduling. Guards, list numbering and state data still distinguish the behavior, but this is a small presentation loss. It requires branch labels or richer inspect outcomes if a UI needs those words.

| Extra rule | Actual cost here |
| --- | --- |
| Internal brand | A mechanical builder change and branded direct-test setup. Existing payment/provider/dispatch endpoints were already internal, so no new production wrapper or schema field. It fixes self-approval from a mistaken public mutation. Internal code still passes role checks. |
| Required refusal policy | Explicit policy fields on every link. More decisions and a small source increase, with meaningful semantic changes on GO, scheduled publication and its supersession chain. Direct and transitive rollback probes reject invalid timer policies. |
| Rethrow caught machine errors | No production endpoint relied on swallowing machine errors, so no application workaround. The new public caught-leave test proves rollback. Returning a rejection after catching an unexpected machine error is intentionally unavailable; check foreseeable missing data before calling. Raw builders/t.run are outside this guarantee. |
| purge | No ordinary scenario endpoint used remove. The deletion tests now need an internal ctx and force for an active parent. Archiving before normal purge withdraws children; forced purge does not cascade, so the orphan fallback is still needed. No extra production purge endpoint was added. |

The retained `at` deadlines are not evidence of an unfixed v5 timer bug: both email_unverified states still expose expiresAt for a 15-minute countdown, with fresh-on-LIFT for history KYC and continuing expiry during parallel suspension; dispatch.offered exposes each driver's fresh 30-second deadline. v5 could express their durations with after, but that would throw away useful countdown data. A fired unchanged at deadline is one-shot, not periodic.

## Checks and evidence

Run from `/Users/m5-mike/dev/me/convex-native-v5/scenarios-b`:

```bash
npm run check
npm run check:probes
npm run measure
npm run diagrams
CONVEX_AGENT_MODE=anonymous npx convex dev --local-cloud-port 3260 --local-site-port 3261
npx tsx scripts/concurrency.ts 40 3
npx tsx scripts/concurrency.ts 100 10
npx tsx scripts/clock-inspect.ts
```

- `npm run check`: both TypeScript projects, **82 tests in 7 files**, local ESLint and generated diagram checks pass.
- `npm run check:probes`: **36** expected-error directives independently removed in a temporary file, each producing a compiler error on the intended next line. Error messages were inspected; wrongTarget and resumeAnything deliberately compile. The temporary file is removed afterward.
- `npm run measure`: reproduces the raw/printer, shared and outside-workaround figures above from the pinned v4 sources and current files.
- `npm run diagrams`: regenerates all nine machine diagrams and the two linked views through the unchanged root `convex/lib/mermaid.ts`. Loading the catalog checks every link/create and timer chain; the removed checkLinks export is no longer used.
- Local `convex dev`: deployment/codegen succeeded on **3260/3261**. The backend was stopped afterward.
- `concurrency.ts 40 3`: **3 held, 37 waitlisted, 0 other**, 636 ms; then **3 concurrent cancels, 3 offered, 34 waiting**.
- `concurrency.ts 100 10`: **10 held, 90 waitlisted, 0 other**, 1,100 ms; then **10 concurrent cancels, 10 offered, 80 waiting**. The two runs used separate slots on the same local backend. These timings are not a version speed comparison.
- `clock-inspect.ts`: a real WebSocket subscription stayed cached at **one update, NO_SHOW=false after slot start**; the authorised desk mutation then succeeded. The unimpersonated operator call still failed the desk role check.
- `git diff --check -- scenarios-b/`: passes. No commits or git mutations outside this folder.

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
  [*] --> held : REQUEST (customer) [1. placeFree, nobodyWaiting]
  [*] --> waitlisted : REQUEST (customer) [else] / joinWaitlist
  held --> confirmed : PAY (server) / confirm
  held --> expired : HOLD_LAPSED after 10 minutes / lapse, sends OFFER to booking (ignore)
  held --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (ignore)
  waitlisted --> offered : OFFER from booking [placeFree, firstInLine] / offerPlace
  waitlisted --> cancelled : CANCEL (customer) / cancel
  offered --> confirmed : PAY (server) / confirm
  offered --> expired : OFFER_LAPSED after 15 minutes / lapse, sends OFFER to booking (ignore)
  offered --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (ignore)
  confirmed --> checked_in : CHECK_IN (desk) / checkIn
  confirmed --> no_show : NO_SHOW (desk) [slotStarted] / markNoShow
  confirmed --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (ignore)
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
  empty --> waiting : JOIN (anyone) / seatHost, creates a player by SEAT
  waiting --> waiting : JOIN (anyone) [hasRoom] / seatPlayer, creates a player by SEAT
  waiting --> countdown : START (host) [enoughPlayers, everyoneReady] / startCountdown
  waiting --> abandoned : PLAYER_LEFT from player [1. nobodyLeft] / abandon
  waiting --> waiting : PLAYER_LEFT from player [else] / passHost
  countdown --> in_progress : GO after 10 seconds / startMatch, sends MATCH_STARTED to player (ignore)
  countdown --> abandoned : PLAYER_LEFT from player [1. nobodyLeft] / abandon
  countdown --> waiting : PLAYER_LEFT from player [else] / passHost
  in_progress --> finished : PLAYER_LEFT from player [1. oneLeft] / finish, sends WON to player (rollback)
  in_progress --> in_progress : PLAYER_LEFT from player [else]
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
  joined --> left : LEAVE (anyone) / leave, sends PLAYER_LEFT to match (ignore)
  ready --> playing : MATCH_STARTED from match
  ready --> left : LEAVE (anyone) / leave, sends PLAYER_LEFT to match (ignore)
  playing --> won : WON from match / win
  playing --> left : LEAVE (anyone) / leave, sends PLAYER_LEFT to match (ignore)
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
  draft --> draft : EDIT (anyone) [noOpenRevision] / startOver, creates a revision by OPEN
  draft --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision (ignore)
  published --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision (ignore)
  published --> published : EDIT (anyone) [noOpenRevision] / openRevision, creates a revision by OPEN
  published --> unpublished : UNPUBLISH (anyone) / unpublish
  published --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision (ignore)
  unpublished --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision (ignore)
  unpublished --> published : REPUBLISH (anyone) / republish
  unpublished --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision (ignore)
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
  in_review --> published : PUBLISH (anyone) / publish, sends REVISION_PUBLISHED to post (rollback)
  in_review --> scheduled : SCHEDULE (anyone) [inFuture] / schedule
  in_review --> discarded : POST_ARCHIVED from post / discard
  scheduled --> scheduled : SCHEDULE (anyone) [inFuture] / schedule
  scheduled --> in_review : UNSCHEDULE (anyone) / submit
  scheduled --> published : PUBLISH (anyone) / publish, sends REVISION_PUBLISHED to post (rollback)
  scheduled --> published : PUBLISH_DUE at publishAt [1. postOpen] / publish, sends REVISION_PUBLISHED to post (ignore)
  scheduled --> discarded : PUBLISH_DUE at publishAt [else] / discard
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
  suspended --> email_unverified : LIFT (admin) [1. was_email_unverified] / resume
  suspended --> link_expired : LIFT (admin) [2. was_link_expired] / resume
  suspended --> email_verified : LIFT (admin) [3. was_email_verified] / resume
  suspended --> identity_pending : LIFT (admin) [4. was_identity_pending] / resume
  suspended --> verified : LIFT (admin) [5. was_verified] / resume
  suspended --> rejected : LIFT (admin) [6. was_rejected] / resume
  suspended --> appeal : LIFT (admin) [7. was_appeal] / resume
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
  offered --> offered : DECLINE (driver) [1. driverFree] / offerToNext
  offered --> ready_for_pickup : DECLINE (driver) [else] / passOn
  offered --> offered : NO_ANSWER at expiresAt [1. driverFree] / offerToNext
  offered --> ready_for_pickup : NO_ANSWER at expiresAt [else] / passOn
  assigned --> picked_up : PICK_UP (driver) / pickUp
  picked_up --> delivered : DELIVER (driver) / deliver, sends DRIVER_FREE to delivery (ignore)
  picked_up --> failed_delivery : FAIL (driver) / fail
  failed_delivery --> returned : RETURN (driver) / giveBack, sends DRIVER_FREE to delivery (ignore)
  delivered --> [*]
  returned --> [*]
```
<!-- /diagram -->
