# Scenarios B on v7: visible failures, the same domain code

I ported all five scenarios, including both KYC variants, to the unchanged v7 library. Machine files and endpoints stay at **1,140 code lines**, or **1,066** through the same TypeScript printer. The five outside-machine workarounds stay too. Shared schema/catalog/builders fall from **112 to 107 lines** because the catalog now owns the builders.

The useful change is correctness under a receiver bug. Booking cancellation and scheduled publication now fail and roll back instead of reporting success with unfinished work. That also means a bug in offering the next booking can prevent a hold expiring, and a bug in offering the next order can prevent recording a completed delivery. I think that is a better failure to expose, but it needs an operator and a retry.

All edits are inside `scenarios-b/`, uncommitted. **Schema changes: none**, including no state-union or application-index changes. The local backend on 3260/3261 was stopped after verification.

## v2 → v3 → v4 → v5 → v6 → v7

Machine counts include state unions and machine files. KYC's shared `states.ts` belongs to history once. The second-machine row is incremental `parallel.ts`, with no appeals and a different suspension timer policy. It is an alternative, not a feature-equivalent replacement.

| Scenario | Machine code lines, v2 → v3 → v4 → v5 → v6 → v7 | Endpoint code lines, v2 → v3 → v4 → v5 → v6 → v7 | Outside-machine workarounds, v2 → v3 → v4 → v5 → v6 → v7 | v7 verdict |
| --- | --- | --- | --- | --- |
| 6. Booking | 169 → 145 → 145 → 149 → 140 → **140** | 30 → 29 → 29 → 29 → 32 → **32** | 2 → 0 → 0 → 0 → 1 → **1** | **Fits with a pattern**: app-side stale check; offer bugs now block cancellation/expiry |
| 7. Lobby and match | 205 → 169 → 175 → 181 → 180 → **180** | 48 → 41 → 42 → 41 → 38 → **38** | 4 → 0 → 0 → 1 → 0 → **0** | **Fits with a pattern**: keep active-parent rollback and ended/missing-parent ignore |
| 8. Publishing | 251 → 192 → 193 → 202 → 191 → **191** | 39 → 44 → 44 → 44 → 42 → **42** | 2 → 0 → 0 → 1 → 0 → **0** | **Fits with a pattern**: orphan fallback stays; receiver bugs now retain a recoverable failed timer |
| 9. KYC, history as data | 290 → 202 → 197 → 203 → 191 → **191** | 53 → 47 → 50 → 50 → 50 → **50** | 4 → 1 → 2 → 2 → 2 → **2** | **Fits with a pattern**: remembered state, restore branches and provider receipts |
| 9. KYC, second machine | 97 → 89 → 94 → 98 → 92 → **92** | Shared endpoint file | 0 → 0 → 0 → 0 → 0 → **0** | **Fits with a pattern**: four explicit access guards |
| 10. Delivery dispatch | 155 → 149 → 140 → 143 → 132 → **132** | 69 → 43 → 49 → 49 → 52 → **52** | 3 → 1 → 1 → 1 → 2 → **2** | **Fits with a pattern**: role re-read, arrival loop, app-side stale check; offer bugs block completion |
| Shared workaround files | 48 → 0 → 0 → 0 → 0 → **0** | | | |
| **Total** | **1,215 → 946 → 944 → 976 → 926 → 926** | **239 → 204 → 214 → 213 → 214 → 214** | **15 → 2 → 3 → 5 → 5 → 5** | No rejected fit |

| Scenario | v2 verdict | v3 verdict | v4 verdict | v5 verdict | v6 verdict | v7 verdict |
| --- | --- | --- | --- | --- | --- | --- |
| Booking | Pattern | Fits, requested state | As is | As is | Pattern for stale check | Same pattern; failure visibility fixed |
| Lobby | Fragile pattern | Fits | As is | Child lookup | Lifecycle-dependent link policy | Same policy still needed for refusals |
| Publishing | Pattern | Fits | Orphan fallback | Fallback plus lookup | Fallback plus sender-row read | Same pattern; timer/receiver atomicity fixed for bugs |
| KYC history | Expensive pattern | Cheaper pattern | Manual history | Same pattern | Same pattern | Same pattern |
| KYC second machine | Pattern | Pattern | Access guards | Same guards | Same guards | Same guards |
| Dispatch | Pattern; position did not fit | Position on its own table | Row-aware role | ID-based role read | Same read plus stale check | Same pattern; completion now depends on receiver health |

### Counting honestly

Before port edits, I pinned `scripts/measure.ts` to task-start **HEAD `092956914cf8fcc1f98461d4e0585e53f3253dc0`**, whose `scenarios-b/` tree was clean. The script reads only that folder's pinned v6 sources and working v7 sources with identical file sets, line filters and TypeScript printer. Imports, types and braces count; blanks and comment-only lines do not. v2 through v5 figures and verdicts are carried forward from v6's README. Only v6 source is recounted; I did not re-run older runtimes.

| Machine files plus endpoints | v6 raw | v7 raw | v6 printer | v7 printer |
| --- | ---: | ---: | ---: | ---: |
| Booking | 172 | 172 | 157 | 157 |
| Lobby | 218 | 218 | 196 | 196 |
| Publishing | 233 | 233 | 215 | 215 |
| KYC history | 241 | 241 | 228 | 228 |
| KYC second machine | 92 | 92 | 90 | 90 |
| Dispatch | 184 | 184 | 180 | 180 |
| **Total** | **1,140** | **1,140** | **1,066** | **1,066** |

Tests, fixtures, generated code, tooling, schema, shared builders/catalog and library are outside those totals. Shared schema/catalog/builders are **79/25/8 in v6**, **79/23/5 in v7**. Including those gives **1,252 → 1,247**, all five saved lines in wiring. Dedicated presentation lines remain **0 → 0**. No domain-code reduction, no removed business workaround, no latency claim.

The five outside-machine workarounds still occupy **11 fragment lines**: booking stale comparison (1), KYC suspended-inquiry lookup/index (5) and provider receipts/table (3), dispatch arrival loop (1) and stale comparison (1). Ordinary auth, data queries and the position table do not count. Machine-internal guards and fallback branches are costs, but do not count as outside-machine workarounds.

## The two worst findings, re-checked

**Lobby: the normal stuck winner stays fixed, including the public mutation.** Public LEAVE and plain `player.send` finish the active match and deliver WON in the same transaction. A refused WON rolls back the leave. A public mutation that catches that error cannot commit either the partial leave or its later name edit.

The guarded rollback/ignore pattern still matters. A bad winner pointing at a player who already left produces `LINK_REFUSED`, which v7 deliberately still isolates below ignore. The existing mechanical-ignore fault test still commits the leave and rolls back the match, so deleting `matchActive` would break the invariant again. It is a refusal, not an arbitrary thrown bug, even if bad application logic caused it. Normal active matches use rollback; ended or missing matches cannot trap a leaving player.

An injected empty WON target still lets a match finish with its named winner `playing`. The library cannot prove a dynamic resolver found its intended receiver. That player can leave afterward, so this is not a permanently stuck player, but winner delivery is not guaranteed under broken wiring. See `lobby.test.ts`: plain-send winner, active-match nested refusal, mechanical-ignore regression, empty-target escape, missing-parent escape, wrong-table target and caught-public-error tests.

**KYC: self-approval stays impossible in both variants, including from a public mutation.** Endpoint validators exclude provider events. Direct and destructured `send` require the internal brand in types and at runtime. Casted public fixtures return `INTERNAL_ONLY` and leave both rows `identity_pending`. The actual internal provider endpoint can approve, while internal code without an admin identity still fails the admin role check. See `kyc.test.ts`, `parallel.test.ts`, `writes.fixture.ts` and `scenarios.check.ts`. Booking PAY keeps the same boundary.

## What refusal-only ignore changes

Exactly two existing expectations flipped:

1. **Booking's OFFER write-then-throw during cancellation.** v6 returned done, cancelled Mia and stranded Ann. v7 throws `Offer implementation broke.`, leaves Mia held and Ann waitlisted, preserves the hold timer and history, and rolls back the injected price write. Retrying cancellation after the fault succeeds and offers Ann.
2. **Publishing's scheduled publish with write-then-throw during SUPERSEDED.** v6 committed the new revision as published while the post kept the old revision. v7 leaves the new revision scheduled, the old revision published, the post pointing at the old revision, and both the receiver's body write and sender history undone. The timer remains, its job is failed and overdue, and rearming after the fault publishes/supersedes consistently.

New fault tests also show booking hold expiry failing until rearmed, archive failing when child withdrawal throws, and DELIVER failing when offering the waiting order throws. Each checks the rolled-back business writes and a successful retry. The timer's own effect failure/rearm test still passes too.

| Link | v7 policy and consequence |
| --- | --- |
| booking → booking OFFER | Ignore a capacity/order refusal. A bug now fails cancellation or expiry. |
| match → player MATCH_STARTED | Ignore a refusal on GO's timer. Any other receiver error now fails GO and rolls back its transaction, including earlier child deliveries. This follows the library rule; no new live GO fault injection was run. |
| match → player WON | Rollback: leave, finish and winner must agree. |
| player → match PLAYER_LEFT | Rollback while active; ignore when ended/missing. Nested rollback refusals still justify the guard. |
| post → revision POST_ARCHIVED | Ignore a refusal. A withdrawal bug now prevents archive; tested with a scheduled child. |
| post → revision SUPERSEDED | Rollback, including below scheduled publication's ignore. |
| revision → post REVISION_PUBLISHED, manual | Rollback all three rows on refusal or bug. |
| revision → post REVISION_PUBLISHED, timer | Ignore a refusal, fail on a bug. Keep postOpen plus discard fallback. |
| delivery → delivery DRIVER_FREE | Ignore a refusal. An offer bug now blocks DELIVER/RETURN and driver release; DELIVER is fault-tested. |

**Publishing's orphan fallback is still needed.** Forced purge does not cascade. With the guard, a scheduled orphan is discarded and spends its timer. Force that guard true and a missing post returns a refusal, so v7 still publishes the orphan, writes ignored history and spends the timer. The existing orphan fault test remains unchanged apart from its name and test helper.

No genuine refusal newly needs handling. Refusals, including `LINK_REFUSED` below ignore, keep v6's behavior. Booking's lowered-capacity expiry still completes and records an ignored offer. What got worse is progress during bugs: cancellation, expiry, archive and recording delivery can wait for unrelated receiver repairs. No app-side catch or new recovery queue was added to hide that tradeoff.

## v6's gaps and costs, re-tested

| Gap or cost | v7 result and evidence |
| --- | --- |
| 1. Receiver-table and sender-ID typing | **Still open.** wrongTarget accepts a player ID for match; plain strings fail; wrong-table delivery throws LINK_TARGET. from.id is still string, and publishing still normalizes it and reads the revision. |
| 2. State-dependent roles | **Still open.** Host/dispatch callers re-read live rows by id. Parallel KYC still has four active guards. Host/driver inspect and suspended-user tests pass. |
| 3. Refusal/lifecycle recovery | **Fixed for arbitrary receiver bugs, still open for refusals/ownership.** The two faults now roll back; failed timers are observable and rearmable. Refused offers can still strand waiters, forced purge still orphans children, and ignored refusals have no durable retry. |
| 4. Same-kind timer renewal | **Unchanged.** A stay keeps after; a fired stay-put after is periodic; refused timers are spent and recorded. Existing at fields renew KYC and dispatch deadlines. No new data needed. Timer regressions and deadline tests pass. |
| 5. One sender per event | **Still open.** Duplicate-sender definition test still rejects it. Publishing DISCARD/POST_ARCHIVED and dispatch OFFER/DRIVER_FREE stay separate names. |
| 6. Children at birth | **Still open.** Start-create negative probe remains. Lobby creates then JOINs; publishing creates then EDITs, transactionally. Typed created IDs still remove endpoint lookup workarounds. |
| 7. Remembered-state restore | **Still open.** History-size test still counts seven SUSPENDs, seven LIFT targets, eight history guards and two meanwhile-provider branches. The resumed-inquiry lookup/index stays. |
| 8. Shared effect/selected target correlation | **Still open.** resumeAnything still compiles; the wrong selected kind throws WRONG_STATE and rolls back. Frozen nested input and cross-state-spread probes still pass. |
| 9. State-dependent app-field immutability | **Still open.** The edit endpoint rejects live edits, but another guarded mutation can patch published body. Runtime and compile probes demonstrate both. |
| 10. Clock-only inspect reactivity | **Still open, live-retested.** One WebSocket update, NO_SHOW still false after start; an authorised mutation uses the current clock and succeeds. |
| 11. Operator method branding | **Fixed.** All four public ctx calls now fail typechecking, with individually audited probes. Casted public runtime fixtures still return INTERNAL_ONLY. Public delivery references now fail a separate type probe. |
| 12. Builder brand exposure | **Closed in the supported API.** guard/internal are gone; catalog owns raw builders and functions.ts re-exports them. Direct tests use root's async asInternal helper. Convex's undocumented registered-function _handler escape remains, as documented by the root README; this is not protection against hostile application code. |

The older costs stay: provider receipts and dedupe are app data; groups are shared as-const fragments; labels are app presentation; expectedState is app-side with a stale result outside results.send; effects have no nested function runners; publication reads the sender's persisted schema. history:false still suppresses steps while refusal/ignored/purge diagnostics survive, and pruning remains explicit. No retention policy was invented. Normal purge still needs a final state and force still does not cascade.

The new local regression tests also check an empty GO: [] is refused at definition, send.to reports the row after a link back to itself, and a catalog send validator rejects undeclared created tables. Required onRefused is now caught by LinkRule itself, rather than only the custom rule check. No domain scenario needed an empty list or omitted policy.

## Still missing, ranked

1. **Recovery for ignored refusals.** A stranded waiter or deliberately misguarded orphan still has only history, no pending delivery to retry. Structured refusal outcomes and opt-in durable recovery would help. v7 fixes hidden arbitrary errors, not this.
2. **Receiver-table and sender-ID typing.** Keep runtime checks, but reject the wrong app-table ID at the resolver and type from.id by sender.
3. **Lifecycle ownership and purge preconditions.** Parent/child cleanup or inbound-reference checks would remove publishing's orphan branch. Force should stay explicit.
4. **Live rows in caller types and sibling access checks.** Lobby/dispatch pay extra reads; KYC repeats access guards.
5. **Optional compare-and-send.** Booking and dispatch still implement transactional stale checks and their result shape themselves.
6. **Remembered-state restore and target correlation.** KYC's branches, guards, inquiry index and timer policy remain manual.
7. **More than one sender per event.** Existing event-name duplication remains.
8. **Children at birth.** Current empty-parent then event orchestration works, but is app ceremony.
9. **State-dependent app-field protection.** Published body remains writable outside the intended endpoint.
10. **Clock readiness hints.** inspect needs a recheck time or explicit scheduled state change for clock-only guards.
11. **Provider receipt/retention helpers.** The transactional dedupe table stays app-owned.

Operator typing drops off the missing list because v7 fixed it. No scenario needs native parallel regions, entry/exit hooks or service invocation. Lobby's 100-player scans, bounded revision scans, dispatch's first-20 waiting scan and never-reset passedOn stay demo policies. Unit tests do not prove concurrent driver assignment; live concurrency runs here cover booking only.

## New problems and limits in v7

- **Receiver health now blocks sender progress.** An offer bug blocks hold expiry or recording a completed trip. This is the main new operational cost. Timers do not retry automatically, so overdue monitoring plus repair/rearm is necessary. Client steps need their caller to retry the whole step. The new tests make this visible.
- **The lobby pattern cannot be deleted.** LINK_REFUSED still isolates under ignore, even when a wrong winner caused it. Refusal-only is not a classifier for correct business logic.
- **Depth is now four.** None of these normal scenario paths requires more than two linked hops; the successful lifecycle tests still pass. A future deeper workflow now fails earlier. I did not repeat the root README's synthetic budget/depth/backend-nesting experiments here, and convex-test does not enforce Convex's nesting cap.
- **Migration touches tests and wiring.** asInternal is async; tests must go through the catalog's builder. This removes the old public brand seam but does not reduce domain complexity.

I found no new implementation defect in this port. Fault injection and the new post-link-result/validator tests run in convex-test. The live backend runs below verify deployment, successful linked booking transactions and real subscription caching, not injected backend failures or a v6/v7 speed comparison.

## Checks and evidence

Run from `/Users/m5-mike/dev/me/convex-native-v7/scenarios-b`:

```bash
npm run typecheck
npm test
npm run check
npm run check:probes
npm run measure
npm run diagrams
npm run dev
npx tsx scripts/concurrency.ts 40 3
npx tsx scripts/concurrency.ts 100 10
npx tsx scripts/clock-inspect.ts
```

- npm run check: both TypeScript projects, **104 tests in seven files**, ESLint and diagram freshness pass.
- npm run check:probes: **47 expected-error directives** removed independently; each fails on its intended next line. wrongTarget and resumeAnything still deliberately compile. The temporary audit file is removed afterward.
- npm run measure: the v6/v7 figures above, pinned to task-start HEAD. npm run diagrams: nine machines and two linked views regenerated with the root renderer; docs prose now says refusals only. The graph rules themselves are unchanged; KYC births now show their sibling machine.
- npm run dev expands to CONVEX_AGENT_MODE=anonymous convex dev --local-cloud-port 3260 --local-site-port 3261. Deployment/codegen succeeded against the fresh local database's existing source schema. Stopped with Ctrl-C afterward; neither port remains listening.
- concurrency.ts 40 3: **3 held, 37 waitlisted, 0 other**, 238 ms; then **3 concurrent cancels, 3 offered, 34 waiting**.
- concurrency.ts 100 10: **10 held, 90 waitlisted, 0 other**, 1,005 ms; then **10 concurrent cancels, 10 offered, 80 waiting**. These are single v7 correctness runs, not a benchmark comparison.
- clock-inspect.ts: one update and NO_SHOW=false after slot start. The unimpersonated desk call is refused; the authorised desk mutation succeeds.
- From the repository root: git diff --check -- scenarios-b/ passes. No commit, git mutation, library edit or work in scenarios-a.

## Generated scenario diagrams

These blocks are replaced by `npm run diagrams`, using `machines.manifests` and `convex/lib/mermaid.ts`. The complete linked views are in [docs/diagrams.md](docs/diagrams.md). Targets found by a query can be empty, so a declared link in a diagram does not guarantee a runtime delivery. The lobby fault-injection test deliberately demonstrates that limit.

### 6. Booking

A guarded start chooses a hold or the waitlist. Timers release holds/offers, and a declared link offers the place to the first waiting booking. Capacity remains a transactional indexed count.

<!-- diagram booking -->
```mermaid
stateDiagram-v2
  direction LR
  state "held" as held
  state "waitlisted" as waitlisted
  waitlisted : joinedAt
  state "offered" as offered
  offered : offeredAt
  state "confirmed" as confirmed
  confirmed : paymentId, paid
  state "checked_in" as checked_in
  checked_in : paymentId, checkedInAt
  state "completed" as completed
  completed : paymentId, completedAt
  state "no_show" as no_show
  no_show : paymentId, markedAt
  state "cancelled" as cancelled
  cancelled : refunded, cancelledAt
  state "expired" as expired
  expired : lapsed
  [*] --> held : REQUEST (customer) [1. placeFree, nobodyWaiting]
  [*] --> waitlisted : REQUEST (customer) [else] / joinWaitlist
  held --> confirmed : PAY(paymentId) (server) / confirm
  held --> expired : HOLD_LAPSED after 10 minutes / lapse, sends OFFER to booking (ignore)
  held --> cancelled : CANCEL (customer) / cancel, sends OFFER to booking (ignore)
  waitlisted --> offered : OFFER from booking [placeFree, firstInLine] / offerPlace
  waitlisted --> cancelled : CANCEL (customer) / cancel
  offered --> confirmed : PAY(paymentId) (server) / confirm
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

The parent owns admission, host handover, countdown and winner selection. Player machines handle readiness/leave/win. Starting uses isolated deliveries. Active-match leaves and naming a winner are atomic rollback links; a finished or missing parent uses ignore.

<!-- diagram match -->
```mermaid
stateDiagram-v2
  direction LR
  state "empty" as empty
  state "waiting" as waiting
  waiting : host
  state "countdown" as countdown
  countdown : host
  state "in_progress" as in_progress
  in_progress : startedAt
  state "finished" as finished
  finished : winner, finishedAt
  state "abandoned" as abandoned
  abandoned : abandonedAt
  [*] --> empty : CREATE (anyone)
  empty --> waiting : JOIN(name) (anyone) / seatHost, creates 1+ player by SEAT
  waiting --> waiting : JOIN(name) (anyone) [hasRoom] / seatPlayer, creates 1+ player by SEAT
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
  state "joined" as joined
  state "ready" as ready
  state "playing" as playing
  state "won" as won
  won : wonAt
  state "left" as left
  left : leftAt
  [*] --> joined : SEAT from match
  joined --> ready : READY (anyone)
  joined --> left : LEAVE (anyone) [1. matchActive] / leave, sends PLAYER_LEFT to match (rollback)
  joined --> left : LEAVE (anyone) [else] / leave, sends PLAYER_LEFT to match (ignore)
  ready --> playing : MATCH_STARTED from match
  ready --> left : LEAVE (anyone) [1. matchActive] / leave, sends PLAYER_LEFT to match (rollback)
  ready --> left : LEAVE (anyone) [else] / leave, sends PLAYER_LEFT to match (ignore)
  playing --> won : WON from match / win
  playing --> left : LEAVE (anyone) [1. matchActive] / leave, sends PLAYER_LEFT to match (rollback)
  playing --> left : LEAVE (anyone) [else] / leave, sends PLAYER_LEFT to match (ignore)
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
  state "draft" as draft
  state "published" as published
  published : live, publishedAt
  state "unpublished" as unpublished
  unpublished : lastLive, unpublishedAt
  state "archived" as archived
  archived : archivedAt
  [*] --> draft : CREATE (anyone)
  draft --> published : REVISION_PUBLISHED from revision / goLive
  draft --> draft : EDIT (anyone) [noOpenRevision] / startOver, creates 1+ revision by OPEN
  draft --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision (ignore)
  published --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision (rollback)
  published --> published : EDIT (anyone) [noOpenRevision] / openRevision, creates 1+ revision by OPEN
  published --> unpublished : UNPUBLISH (anyone) / unpublish
  published --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision (ignore)
  unpublished --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision (rollback)
  unpublished --> published : REPUBLISH (anyone) / republish
  unpublished --> archived : ARCHIVE (anyone) / archive, sends POST_ARCHIVED to revision (ignore)
  archived --> [*]
```
<!-- /diagram -->

<!-- diagram revision -->
```mermaid
stateDiagram-v2
  direction LR
  state "draft" as draft
  state "in_review" as in_review
  in_review : submittedAt
  state "scheduled" as scheduled
  scheduled : publishAt
  state "published" as published
  published : publishedAt
  state "superseded" as superseded
  superseded : publishedAt, supersededAt
  state "discarded" as discarded
  discarded : discardedAt
  [*] --> draft : OPEN from post
  draft --> in_review : SUBMIT (anyone) / submit
  draft --> discarded : DISCARD (anyone) / discard
  draft --> discarded : POST_ARCHIVED from post / discard
  in_review --> draft : REQUEST_CHANGES (anyone)
  in_review --> published : PUBLISH (anyone) / publish, sends REVISION_PUBLISHED to post (rollback)
  in_review --> scheduled : SCHEDULE(publishAt) (anyone) [inFuture] / schedule
  in_review --> discarded : POST_ARCHIVED from post / discard
  scheduled --> scheduled : SCHEDULE(publishAt) (anyone) [inFuture] / schedule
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
  state "email_unverified" as email_unverified
  email_unverified : token, resends, expiresAt
  state "link_expired" as link_expired
  link_expired : resends
  state "email_verified" as email_verified
  email_verified : verifiedAt
  state "identity_pending" as identity_pending
  identity_pending : inquiryId
  state "verified" as verified
  verified : inquiryId, verifiedAt
  state "rejected" as rejected
  rejected : inquiryId, reason, appealed
  state "appeal" as appeal
  appeal : inquiryId, reason, message
  state "suspended" as suspended
  suspended : reason, suspendedAt, resume
  [*] --> email_unverified : SIGN_UP (user) / sendFirstLink
  email_unverified --> email_verified : VERIFY_EMAIL(token) (user) [tokenMatches] / verifyEmail
  email_unverified --> email_unverified : RESEND (user) [canResend] / sendLink
  email_unverified --> link_expired : LINK_EXPIRED at expiresAt / expireLink
  email_unverified --> suspended : SUSPEND(reason) (admin) / suspend
  link_expired --> email_unverified : RESEND (user) [canResend] / sendLink
  link_expired --> suspended : SUSPEND(reason) (admin) / suspend
  email_verified --> identity_pending : START_IDENTITY (user) / startIdentity
  email_verified --> suspended : SUSPEND(reason) (admin) / suspend
  identity_pending --> verified : IDENTITY_APPROVED(inquiryId) (server) [sameInquiry] / approve
  identity_pending --> rejected : IDENTITY_DECLINED(inquiryId, reason) (server) [sameInquiry] / decline
  identity_pending --> suspended : SUSPEND(reason) (admin) / suspend
  verified --> suspended : SUSPEND(reason) (admin) / suspend
  rejected --> appeal : APPEAL(message) (user) [canAppeal] / appeal
  rejected --> suspended : SUSPEND(reason) (admin) / suspend
  appeal --> verified : UPHOLD_APPEAL (admin) / upholdAppeal
  appeal --> rejected : DENY_APPEAL (admin) / denyAppeal
  appeal --> suspended : SUSPEND(reason) (admin) / suspend
  suspended --> email_unverified : LIFT (admin) [1. was_email_unverified] / resume
  suspended --> link_expired : LIFT (admin) [2. was_link_expired] / resume
  suspended --> email_verified : LIFT (admin) [3. was_email_verified] / resume
  suspended --> identity_pending : LIFT (admin) [4. was_identity_pending] / resume
  suspended --> verified : LIFT (admin) [5. was_verified] / resume
  suspended --> rejected : LIFT (admin) [6. was_rejected] / resume
  suspended --> appeal : LIFT (admin) [7. was_appeal] / resume
  suspended --> suspended : IDENTITY_APPROVED(inquiryId) (server) [resumesPending] / resultMeanwhile
  suspended --> suspended : IDENTITY_DECLINED(inquiryId, reason) (server) [resumesPending] / resultMeanwhile
```
<!-- /diagram -->

### 9. KYC, a second machine

Access suspension leaves onboarding in place. Its deadline continues while suspended, and the provider's result lands without special suspended branches. Four user transitions explicitly check active.

<!-- diagram onboarding -->
```mermaid
stateDiagram-v2
  direction LR
  state "email_unverified" as email_unverified
  email_unverified : token, resends, expiresAt
  state "link_expired" as link_expired
  link_expired : resends
  state "email_verified" as email_verified
  email_verified : verifiedAt
  state "identity_pending" as identity_pending
  identity_pending : inquiryId
  state "verified" as verified
  verified : inquiryId, verifiedAt
  state "rejected" as rejected
  rejected : inquiryId, reason, appealed
  [*] --> email_unverified : SIGN_UP (user) / sendFirstLink, born with access
  email_unverified --> email_verified : VERIFY_EMAIL(token) (user) [active, tokenMatches] / verifyEmail
  email_unverified --> email_unverified : RESEND (user) [active, canResend] / sendLink
  email_unverified --> link_expired : LINK_EXPIRED at expiresAt / expireLink
  link_expired --> email_unverified : RESEND (user) [active, canResend] / sendLink
  email_verified --> identity_pending : START_IDENTITY (user) [active] / startIdentity
  identity_pending --> verified : IDENTITY_APPROVED(inquiryId) (server) [sameInquiry] / approve
  identity_pending --> rejected : IDENTITY_DECLINED(inquiryId, reason) (server) [sameInquiry] / decline
  verified --> [*]
  rejected --> [*]
```
<!-- /diagram -->

<!-- diagram access -->
```mermaid
stateDiagram-v2
  direction LR
  state "active" as active
  state "suspended" as suspended
  suspended : reason, suspendedAt
  [*] --> active : SIGN_UP (user), born with onboarding
  active --> suspended : SUSPEND(reason) (admin) / suspend
  suspended --> active : LIFT (admin)
```
<!-- /diagram -->

### 10. Dispatch

Offers choose one available driver transactionally. Each driver gets its own deadline. Position pings update driverLocations, never delivery state, and only the current trip's driver may send them. An app-side expected-state check survives those pings.

<!-- diagram delivery -->
```mermaid
stateDiagram-v2
  direction LR
  state "ready_for_pickup" as ready_for_pickup
  ready_for_pickup : passedOn
  state "offered" as offered
  offered : expiresAt, driver, passedOn
  state "assigned" as assigned
  assigned : driver
  state "picked_up" as picked_up
  picked_up : driver, pickedUpAt
  state "delivered" as delivered
  delivered : driver, deliveredAt
  state "failed_delivery" as failed_delivery
  failed_delivery : driver, reason
  state "returned" as returned
  returned : returnedAt
  [*] --> ready_for_pickup : CREATE (server) / ready
  ready_for_pickup --> offered : OFFER (server) [driverFree] / offerToNext
  ready_for_pickup --> offered : DRIVER_FREE from delivery [driverFree] / offerToNext
  offered --> assigned : ACCEPT (driver) / assign
  offered --> offered : DECLINE (driver) [1. driverFree] / offerToNext
  offered --> ready_for_pickup : DECLINE (driver) [else] / passOn
  offered --> offered : NO_ANSWER at expiresAt [1. driverFree] / offerToNext
  offered --> ready_for_pickup : NO_ANSWER at expiresAt [else] / passOn
  assigned --> picked_up : PICK_UP(lat, lng) (driver) / pickUp
  picked_up --> delivered : DELIVER (driver) / deliver, sends DRIVER_FREE to delivery (ignore)
  picked_up --> failed_delivery : FAIL(reason) (driver) / fail
  failed_delivery --> returned : RETURN (driver) / giveBack, sends DRIVER_FREE to delivery (ignore)
  delivered --> [*]
  returned --> [*]
```
<!-- /diagram -->
