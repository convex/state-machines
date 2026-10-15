# Scenarios B on v3: the same five machines, and what got simpler

Five of the ten scenarios v2 was stress-tested on (a booking with a waitlist, a multiplayer lobby, content publishing, onboarding with KYC, and delivery dispatch) are in v2's `scenarios-b/`, and its write-up listed eleven library gaps and the workarounds they forced (`convex-native-v2/scenarios-b/README.md`). These are the same five, ported to v3 (`convex/lib/machine.ts` at the root, unchanged), with v3's names: unions tagged with `kind` on `state` (or `<name>State`), no revs, events grouped by who may send them, timers as events, links as typed `send(...)` calls in effects, and partial updates for staying put. Every workaround v3 made unnecessary is deleted, and the tests are v2's, adapted, plus new ones for what v3 changed.

```bash
cd scenarios-b
npm run check                      # tsc on convex/ and scripts/, 56 tests, diagrams up to date
npx tsx scripts/diagrams.ts        # rewrite docs/diagrams.md and the diagrams below
npm run dev                        # a local backend on 3260 (CONVEX_AGENT_MODE=anonymous)
npx tsx scripts/concurrency.ts 40 3      # 40 bookings at once for 3 places, then the held ones cancel at once
```

## v2's gaps: what v3 closed

| # | v2's gap | Bit in v2 | Now | How, or what's left |
| --- | --- | --- | --- | --- |
| 1 | `sends` only reaches an ID on the sender's row, before the step | 4 of 5 | **Closed** | An effect finds any row and `send`s to it, one ID or a list. Every follow-up is gone. Left: the effect's reads see the world before its own row is saved (new problem 3) |
| 2 | No events only the system may send | 5 of 5 | **Closed** | `server` events (only the app's internalMutation can send them) and events from a named machine. Left: admins and drivers are still public callers checked by hand (change 4 below) |
| 3 | A stay-put effect returns the whole member | 4 of 5 | **Closed** | A partial, or nothing, and `...state` works. Left: a type hole when one effect both stays and moves (new problem 6) |
| 4 | A list of transitions type-checks to `never` | 3 of 5 | **Closed** | Lists type-check, each item on its own, misspelled options included. `choice()` is gone |
| 5 | A refused link throws and rolls the sender back | 2 of 5 | **Closed, with a catch** | The sender stands and the receiver records the refusal, if it keeps history (new problems 1 and 2) |
| 6 | Timers only fire `ms` after entering, to one target | 2 of 5 | **Closed** | `after` or `at` a field of the state's data, several per state, handled by `on` like any event, so a timer can take a guarded list |
| 7 | No entry or exit effects | 2 of 5 | **Open, and nothing here needs it now** | Timers clean up after themselves, which was publishing's need. Capacity is still a count, not a counter |
| 8 | A step can't hand back what its effect made | 2 of 5 | **Closed for creates** | `SendResult.created`. The IDs are plain strings |
| 9 | `create` only inserts in the initial state | 1 of 5 | **Half closed** | Any declared start state. A start that depends on a guard still needs a state of its own (booking's `requested`), because `create` runs no guards |
| 10 | No history states | 1 of 5 | **Open, cheaper** | 7 resume effects are 1 now; the 7 branches, 7 guards, the webhook copies and the second index stay |
| 11 | `sender.id` is a plain string; `cancelIfPending` isn't exported | 1 of 5 each | **Closed** | A link's payload is typed (`revision: v.id("revisions")`), and nothing here needs `cancelIfPending` |

### The library changes still wanted, ranked

1. **Record every refusal, and let "nothing to do" be said.** A refused link or timer is recorded only by a machine that keeps history; without it, nothing remembers and nothing tries again (tested in booking). And a refusal is now also how a machine says "noted, nothing to do" (the match mid-game), so its history fills with refusals that aren't. Wanted: refusals in the machineStore whether or not history is on, and a declared no-op (`PLAYER_LEFT: { ignore: true }`) that writes nothing and draws as "noted".
2. **History states.** The biggest pattern left: KYC's suspension still costs 10 transitions, 8 guards, 3 effects and a second index. A guard that's told which branch it guards (`to`, as effects are now) would cut the 7 `was_*` guards to 1; a built-in history target (`LIFT: { to: "$history" }`, the member kept by the library) would cut the rest.
3. **A guarded start.** `create` runs no guards, so a booking whose start depends on capacity is created in `requested` and stepped at once; created `held`, the capacity rule would move into the endpoint, where nothing checks it. Wanted: `create(ctx, doc, { event })`, create then the first step in one call, or guards on start states.
4. **Callers by role.** v3 has public and server. An admin (KYC) or a driver (dispatch) is a public caller, and each of their transitions carries a hand-written identity guard: `isAdmin` on 12 transitions (6 events) across KYC's two versions, a driver guard on 7 of dispatch's (6 events). Wanted: declared caller groups with one check each (`events: { admin: {...} }`, `callers: { admin: (ctx) => ... }`), so the types, `inspect` and a new transition all know.
5. **An event with more than one kind of sender.** The same rule from a caller and from a machine needs two event names and two transitions: dispatch's `OFFER` and `DRIVER_FREE`, publishing's `DISCARD` and `POST_ARCHIVED`.
6. **Close the two type holes**: an effect shared by a stay and a move accepts a partial for the move, and one effect for several targets can return any target's data. Both pass `tsc` and only the schema catches them, at runtime (`scenarios.check.ts`).
7. Smaller: type `created[].id` and a link's `to` by machine; a way to say an app field is frozen in some states (publishing's content); exit effects (gap 7), if a counter is ever wanted.

## Before and after

| | Machine files, code lines | Endpoints, code lines | Workarounds and follow-ups outside the machine | Verdict, v2 | Verdict, v3 |
| --- | --- | --- | --- | --- | --- |
| 6. Booking | 169 → 145 | 30 → 29 | 2 → 0 | Fits with a pattern | **Fits** (one state that lives for one mutation) |
| 7. Lobby and match | 205 → 169 | 48 → 41 | 4 → 0 | Fits with a pattern, the most fragile | **Fits** |
| 8. Publishing | 251 → 192 | 39 → 44 | 2 → 0 | Fits with a pattern | **Fits** |
| 9. KYC, history as data | 290 → 202 | 53 → 47 | 4 → 1 | Fits with a pattern, at a price | **Fits with a pattern**, cheaper (3 effects where v2 needed 10) |
| 9. KYC, a second machine | 97 → 89 | (same file) | 0 → 0 | Fits with a pattern | **Fits with a pattern** (unchanged) |
| 10. Delivery dispatch | 155 → 149 | 69 → 43 | 3 → 1 | Fits with a pattern; the position doesn't fit | **Fits**; the position stays on its own table, on purpose |
| Shared workaround files | 48 → 0 | | `followUps.ts`, `workarounds.ts`, the timer mutation's follow-ups | | |
| **Total** | **1,215 → 946** | **239 → 204** | **15 → 2** | | |

How it's counted: code lines are lines that aren't blank or only a comment, in each scenario's `states.ts` and machine files; the shared row is `followUps.ts` (42), `workarounds.ts` (4) and the two lines of `timers.ts` that ran follow-ups. About 90 of the 269 lines saved are v3's leaner rules format, not the gaps: v2 declared every effect twice (its `returns` and description in the rules, then its code), and carried `id`, `description` and `rev`. The rest is workarounds deleted, net of what v3's way costs (links in effects, a second event name in dispatch).

What's counted as outside the machine, in v2: booking's waitlist follow-up and `choice()`; the lobby's two follow-ups, `choice()` and the endpoint's `newest()`; publishing's hand-made timer (its job field, `isDue`, `PUBLISH_DUE` and the `publishDue` mutation) and the copied `cancelIfPending`; KYC's `choice()`, `withoutTimer()`, `resumeAs()` and the second index; dispatch's two follow-ups and `addDriver`'s `offerWaiting`. In v3: KYC's second index, and `addDriver`'s offer loop (drivers aren't a machine). Not counted on either side: creating a row and stepping it at once (booking's REQUEST, dispatch's OFFER), which both versions still do.

## The two worst findings, re-checked

**The lobby's stuck winner is gone, twice over.** In v2, a plain `player.send` for the last LEAVE skipped the follow-up, so the winner stayed `playing` in a finished match, and her own LEAVE threw `LINK_REJECTED` because the finished match refused the news. Now the `finish` effect that picks the winner sends her WON in the same step (`lobby.test.ts`, "a plain send can't skip the winner"). And if a buggy `finish` forgets her (mocked), leaving her `playing` in a finished match as v2 did, her LEAVE is refused by the match, recorded, and she leaves anyway ("a match that refuses the news can't wedge the player who sent it").

**KYC's self-approval is impossible by construction.** IDENTITY_APPROVED and IDENTITY_DECLINED are `server` events. The public endpoint takes `kyc.publicEvents`, which doesn't include them, so the argument validator refuses them; calling `kyc.send` from a public mutation is a compile error (`Property '[SERVER]' is missing in type 'MutationCtx'`, `scenarios.check.ts`) and, past a cast, `SERVER_EVENT` at runtime; and `inspect` lists them as the server's (`kyc.test.ts`, "a user can't approve themselves"). Nobody has to remember a guard. The same check found the twin v2 missed: booking's PAY was a caller event, so a customer could confirm a place with a made-up payment ID. It's a server event now, sent by the payment webhook's internalMutation.

## New problems v3 brings

1. **A refusal is only recorded if the receiver keeps history.** The sender stands, which is right, but a machine without `history` keeps no trace of a refused link, and nothing tries again. Tested in booking: if OFFER's guard refuses, the cancel stands, the place is free, the first in line is still waiting, and only the canceller's `SendResult` says so. A timer is worse: its delivery removes the timer, then runs the step, so a guard that refuses a timer's event leaves the state with no timer and, without history, tells nobody (read from `deliver` in `machine.ts`). None of these timers can be refused (dispatch's has an unguarded last branch), but one `postOpen` on PUBLISH_DUE would have brought back v2's revision that stays "scheduled" for good, silently.
2. **"Refused" now also means "nothing to do".** A match with others still playing refuses PLAYER_LEFT, and its history says `refused: "More than one player is still playing."` for every leave. The alternative, a stay-put transition with no effect, writes the match's row (and wakes everything that reads it) to say nothing changed.
3. **An effect's reads see the world before its own step; its links arrive after.** The booking's cancel finds the first in line while its own row is still in its old state, and OFFER arrives once the row is saved. That's right only because a booking that frees a place isn't in the line; a waitlisted booking that cancelled would find itself. v2's follow-up ran after the step and saw the new world. Nothing checks this; only a comment in `booking.ts` says so.
4. **No `actor`.** Who's asking is `ctx.auth` (the scenarios now authenticate, with convex-test identities), or a payload field. A payload field on a public event is the client's to fill, and the natural endpoint passes `publicEvents` straight through. And an identity guard means different things depending on how the event arrives: a link runs under the original caller's identity, a timer under none.
5. **One event, one kind of sender**, so the same rule gets two names (change 5 in the ranking).
6. **Two type holes where effects are shared** (`scenarios.check.ts`, the two probes that should fail and don't). `passHost` stays in `waiting` and also moves `countdown` to `waiting`, so its return type is a partial or the whole member, and `{}` passes: from `countdown` it would write a `waiting` with no host. KYC's one `resume` effect serves seven targets, so returning rejected's data on the way to `verified` passes too. The library owns `kind` and relabels whatever the effect returns, so only the schema notices, at runtime. The effect checks `to` itself.
7. **`inspect` lists server events alongside public ones** (`caller: "server"`), so a page that turns every event into a button has to filter them.

None of this undoes the result: every follow-up and every hand-made timer is gone, the two worst findings can't happen, and every link is in the manifest and the diagrams.

## Checks

- `npm run check`: `tsc --noEmit` on `convex/` and on `scripts/`, then 56 tests in 6 files, then `docs/diagrams.md` and the diagrams in this README up to date, with `checkLinks` on all nine machines.
- `convex/scenarios.check.ts`: 23 `@ts-expect-error` probes, each checked to fail for the reason it states (each directive removed in turn, every error read), plus the two that should fail and don't (new problem 6).
- On a local backend (`convex-local-backend` precompiled-2026-10-06, port 3260), because convex-test runs mutations one at a time, `scripts/concurrency.ts`: 40 bookings at once for 3 places gave 3 held and 37 waitlisted, twice; 100 for 10 gave 10 and 90. Then the held bookings cancelled at once, each finding the first in line and linking OFFER to it: 3 of 3 and 10 of 10 places were offered. With a temporary `console.log` in the cancel's finder, 10 cancels at once ran it 24 times, so they conflicted and retried, and each place still went to a different booking.
- The root's lint rules cover this folder now (v3's root config doesn't ignore it), without type information (the root's typed block is for its own `convex/` and `scripts/`): 40 files, no findings. v2's deliberate `deliveries.location?` is gone.
- v2's `scripts/subscriptions.ts` is gone with the position on the delivery row: its result (a board query ran again 10 times for 10 pings on the row, 0 times on their own table) is why the position is on its own table here. The PNGs aren't regenerated (no mermaid-cli here).

## 6. Booking

**The story.** A customer asks for a place in a time slot. If one's free and nobody's waiting, it's held for 10 minutes while they pay; if not, they join the waitlist. Paid means confirmed, then checked in and completed, or a no-show once the slot has started; a hold, an offer or a paid place can be cancelled. When a place frees up (a cancel, or a hold or offer running out), the first booking in line is offered it for 15 minutes.

**Verdict: fits.** The lifecycle, both timers, capacity (a guard that counts rows) and now the waitlist offer fit as is. The step that frees a place finds the first in line and links OFFER to it, in the same transaction; only a booking can send OFFER, and no plain `send` can skip it (tested). The one pattern left is `requested`, a state that lives for one mutation, because the start depends on capacity and `create` runs no guards.

**Removed**: the waitlist follow-up and its `sendThen` wiring, `choice()` for REQUEST, OFFER as a caller event, the `timer` fields in `held` and `offered`, and one of the two lapse effects (one `lapse` serves both timers: the event says which ran out).

**Left**: `requested` (gap 9). OFFER keeps `placeFree` and `firstInLine`, now as defence against a sender's mistake rather than the only thing making a public event safe.

**Changed on purpose**: PAY is a server event, from the payment webhook (`paid`, an internalMutation). In v2 a customer could send it.

**New problems**: a refused OFFER isn't recorded, because booking keeps no history (problem 1, tested), and the cancel's finder runs before its own row is saved (problem 3).

<!-- diagram booking -->
```mermaid
stateDiagram-v2
  direction LR
  state "Requested" as requested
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
  state cancellable {
    state "Held" as held
    state "Waitlisted" as waitlisted
    waitlisted : joinedAt
    state "Offered a place" as offered
    offered : offeredAt
    state "Confirmed" as confirmed
    confirmed : paymentId, paid
  }
  note right of cancellable : Can be cancelled
  [*] --> requested
  cancellable --> cancelled : CANCEL / cancel, sends OFFER to booking
  requested --> held : REQUEST [placeFree, nobodyWaiting]
  requested --> waitlisted : REQUEST / joinWaitlist
  held --> confirmed : PAY (server) / confirm
  held --> expired : HOLD_LAPSED after 10 minutes / lapse, sends OFFER to booking
  waitlisted --> offered : OFFER from booking [placeFree, firstInLine] / offerPlace
  offered --> confirmed : PAY (server) / confirm
  offered --> expired : OFFER_LAPSED after 15 minutes / lapse, sends OFFER to booking
  confirmed --> checked_in : CHECK_IN / checkIn
  confirmed --> no_show : NO_SHOW [slotStarted] / markNoShow
  checked_in --> completed : COMPLETE / complete
  completed --> [*]
  no_show --> [*]
  cancelled --> [*]
  expired --> [*]
```
<!-- /diagram -->

## 7. Multiplayer lobby and match

**The story.** A match is a lobby until it starts. Players join and leave; the first one in hosts, and if the host leaves the next to have joined takes over. When everyone's ready, the host starts a 10-second countdown, which anyone leaving cancels. The match runs until one player is left, who wins. Players are child rows with a machine of their own.

**Verdict: fits.** v2's most fragile scenario is one of the cleanest now. The countdown's GO timer links MATCH_STARTED to every ready player (a fan-out to the rows its effect found), and `finish` links WON to the winner it chose, both in the step itself. A refused PLAYER_LEFT no longer rolls the leaver back, so `in_progress` doesn't have to accept the news. JOIN hands back the new player from `SendResult.created`.

**Removed**: both follow-ups and `sendThen`, three `choice()`s, the stay-put no-op that accepted PLAYER_LEFT (and wrote the row and bumped the rev), the `matchStarted` and `isWinner` guards (only the match can send those events now), the endpoint's `newest()`, `seatPlayer` returning `{ host }` again, the countdown's `timer` field, and the `sender` lookup (PLAYER_LEFT carries a typed `player`).

**Left**: nothing outside the machine. `isHost` reads the caller's identity.

**New problems**: every mid-game leave is a refusal in the match's history (problem 2), and `passHost` is where the shared-effect type hole shows (problem 6).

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
  [*] --> empty
  empty --> waiting : JOIN / seatHost, creates a player
  waiting --> waiting : JOIN [hasRoom] / seatPlayer, creates a player
  waiting --> countdown : START [isHost, enoughPlayers, everyoneReady] / startCountdown
  waiting --> abandoned : PLAYER_LEFT from player [nobodyLeft] / abandon
  waiting --> waiting : PLAYER_LEFT from player / passHost
  countdown --> in_progress : GO after 10 seconds / startMatch, sends MATCH_STARTED to player
  countdown --> abandoned : PLAYER_LEFT from player [nobodyLeft] / abandon
  countdown --> waiting : PLAYER_LEFT from player / passHost
  in_progress --> finished : PLAYER_LEFT from player [oneLeft] / finish, sends WON to player
  finished --> [*]
  abandoned --> [*]
```
<!-- /diagram -->

<!-- diagram player -->
```mermaid
stateDiagram-v2
  direction LR
  state "Won" as won
  won : wonAt
  state "Left" as left
  left : leftAt
  state inMatch {
    state "Joined" as joined
    state "Ready" as ready
    state "Playing" as playing
  }
  note right of inMatch : In the match
  [*] --> joined
  inMatch --> left : LEAVE / leave, sends PLAYER_LEFT to match
  joined --> ready : READY
  ready --> playing : MATCH_STARTED from match
  playing --> won : WON from match / win
  won --> [*]
  left --> [*]
```
<!-- /diagram -->

## 8. Content publishing

**The story.** A post is what readers see. Its content lives in revisions: a draft is submitted for review, then published now or scheduled days ahead, and rescheduling moves the time. Editing a published post starts a new draft revision from the live one, and when that's published it replaces the live one, which is marked superseded. A post can be unpublished, republished and archived.

**Verdict: fits.** The scheduled publish is the state's own timer, due at `publishAt`: rescheduling stays put with a partial update and the timer moves with the field, and every way out of `scheduled` cancels it (tested: three days, rescheduled to five, nothing on day three, published on day five, the step in the history as `by: "timer"`). Archiving now reaches the revisions still on their way and withdraws them, which cancels a scheduled one's timer; v2 left it "scheduled" for good.

**Removed**: the whole hand-made timer (the job in the state's data, the copied `cancelIfPending`, `isDue`, `PUBLISH_DUE` as a caller event, the `publishDue` mutation), `postOpen` (no revision of an archived post is still open, so the child no longer repeats the parent's rule), `openRevision` returning `{ live, publishedAt }` again, and `goLive`'s cast of `sender.id`. EDIT hands back the new revision.

**Left**: content is app data, so "only a draft can be edited" is the endpoint's rule, and `revision.create` from another endpoint isn't stopped by `noOpenRevision` (as in v2).

**New problems**: withdrawing on archive needed a second event (POST_ARCHIVED next to DISCARD, problem 5).

<!-- diagram post -->
```mermaid
stateDiagram-v2
  direction LR
  state "Archived" as archived
  archived : archivedAt
  state open {
    state "Never published" as draft
    state "Published" as published
    published : live, publishedAt
    state "Unpublished" as unpublished
    unpublished : lastLive, unpublishedAt
  }
  note right of open : Not archived
  [*] --> draft
  open --> archived : ARCHIVE / archive, sends POST_ARCHIVED to revision
  draft --> published : REVISION_PUBLISHED from revision / goLive
  draft --> draft : EDIT [noOpenRevision] / startOver, creates a revision
  published --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision
  published --> published : EDIT [noOpenRevision] / openRevision, creates a revision
  published --> unpublished : UNPUBLISH / unpublish
  unpublished --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision
  unpublished --> published : REPUBLISH / republish
  archived --> [*]
```
<!-- /diagram -->

<!-- diagram revision -->
```mermaid
stateDiagram-v2
  direction LR
  state "Published" as published
  published : publishedAt
  state "Superseded" as superseded
  superseded : publishedAt, supersededAt
  state "Discarded" as discarded
  discarded : discardedAt
  state open {
    state "Draft" as draft
    state "In review" as in_review
    in_review : submittedAt
    state "Scheduled" as scheduled
    scheduled : publishAt
  }
  note right of open : On its way
  [*] --> draft
  open --> discarded : POST_ARCHIVED from post / discard
  draft --> in_review : SUBMIT / submit
  draft --> discarded : DISCARD / discard
  in_review --> draft : REQUEST_CHANGES
  in_review --> published : PUBLISH / publish, sends REVISION_PUBLISHED to post
  in_review --> scheduled : SCHEDULE [inFuture] / schedule
  scheduled --> scheduled : SCHEDULE [inFuture] / schedule
  scheduled --> in_review : UNSCHEDULE / submit
  scheduled --> published : PUBLISH / publish, sends REVISION_PUBLISHED to post
  scheduled --> published : PUBLISH_DUE at publishAt / publish, sends REVISION_PUBLISHED to post
  published --> superseded : SUPERSEDED from post / supersede
  superseded --> [*]
  discarded --> [*]
```
<!-- /diagram -->

## 9. Onboarding and KYC

**The story.** A new user verifies their email with a magic link that works for 15 minutes and can be resent three times. Then an identity check with an outside provider, whose webhook says verified or rejected; a rejection can be appealed once, and an admin decides. An admin can suspend the user from any state, and lifting the suspension returns them to the state they were in: XState's history state.

**Verdict: fits with a pattern, and a cheaper one.** History as data still works the same way (`suspended.resume`, tested from four states, a fresh 15 minutes for the link on lift, a result that landed meanwhile kept), but the suspension now costs 10 transitions, 8 guards and 3 effects, where v2 needed 10, 8 and 10. One `resume` effect serves all seven LIFT branches, because an effect is told which branch it's in (`to`) and the library owns `kind`. `suspend` copies the state as it is, since a timer is no longer part of it. The second machine on the row (`parallel.ts`, `members.onboardingState` and `members.accessState`) is unchanged at 2 transitions, 2 guards and 1 effect, plus `active` on 4 user steps, and it's still what I'd ship.

**Removed**: the `fromProvider` actor guard (server events, see above), `choice()` for LIFT, `withoutTimer()` and the test that showed only the schema caught a kept timer, six of the seven `resume_*` effects and `resumeAs()`'s cast, one of the two while-suspended effects (a partial update of `resume` serves both), and the endpoint's `admin: true` argument, which stood in for auth: `isAdmin` reads the caller's identity now.

**Left**: the 7 LIFT branches with 7 `was_*` guards (a guard can't see which branch it guards), the webhook's two transitions while suspended, and the second index on `state.resume.inquiryId` (gap 10). `isAdmin` on 12 transitions across the two versions (ranked change 4).

**New problems**: one effect for seven targets is where the second type hole shows (problem 6): the types accept any of the seven states' data, and the effect checks `to` itself.

<!-- diagram kyc -->
```mermaid
stateDiagram-v2
  direction LR
  state "Suspended" as suspended
  suspended : reason, suspendedAt, resume
  state active {
    state "Email not verified" as email_unverified
    email_unverified : token, resends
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
  }
  note right of active : Not suspended
  [*] --> email_unverified
  active --> suspended : SUSPEND [isAdmin] / suspend
  email_unverified --> email_verified : VERIFY_EMAIL [tokenMatches] / verifyEmail
  email_unverified --> email_unverified : RESEND [canResend] / sendLink
  email_unverified --> link_expired : LINK_EXPIRED after 15 minutes / expireLink
  link_expired --> email_unverified : RESEND [canResend] / sendLink
  email_verified --> identity_pending : START_IDENTITY / startIdentity
  identity_pending --> verified : IDENTITY_APPROVED (server) [sameInquiry] / approve
  identity_pending --> rejected : IDENTITY_DECLINED (server) [sameInquiry] / decline
  rejected --> appeal : APPEAL [canAppeal] / appeal
  appeal --> verified : UPHOLD_APPEAL [isAdmin] / upholdAppeal
  appeal --> rejected : DENY_APPEAL [isAdmin] / denyAppeal
  suspended --> email_unverified : LIFT [isAdmin, was_email_unverified] / resume
  suspended --> link_expired : LIFT [isAdmin, was_link_expired] / resume
  suspended --> email_verified : LIFT [isAdmin, was_email_verified] / resume
  suspended --> identity_pending : LIFT [isAdmin, was_identity_pending] / resume
  suspended --> verified : LIFT [isAdmin, was_verified] / resume
  suspended --> rejected : LIFT [isAdmin, was_rejected] / resume
  suspended --> appeal : LIFT [isAdmin, was_appeal] / resume
  suspended --> suspended : IDENTITY_APPROVED (server) [resumesPending] / resultMeanwhile
  suspended --> suspended : IDENTITY_DECLINED (server) [resumesPending] / resultMeanwhile
```
<!-- /diagram -->

The second machine on the row's diagrams are in `docs/diagrams.md`.

## 10. Delivery dispatch

**The story.** An order is ready for pickup. It's offered to a free driver for 30 seconds; a decline or no answer moves it to the next driver, and if nobody's left it waits until a driver comes free. An accepted delivery is picked up, then delivered, or fails and goes back to the shop. While it's on the road, the driver's app reports its position every few seconds.

**Verdict: fits; the position stays outside the machine, on purpose.** The offer's timer is an event with a guarded list: the next driver (back into `offered`, with a fresh 30 seconds) or back to waiting. A decline is the same list. A driver who comes free is offered the oldest delivery waiting that they haven't passed on: the step that frees them links DRIVER_FREE to it. One driver is still never offered two deliveries at once (tested). The position is on `driverLocations`, keyed by delivery, as v2 recommended and v3's lint advice now says: a ping never touches the delivery's row, so the driver app's `expectedState` still holds after three pings, where v2's ping-as-a-step got `conflict` (tested).

**Removed**: both follow-ups and `sendThen`, `ready_for_pickup` as a hand-back state entered and left in one transaction, the `timer` field, the position in `picked_up` and on the row (`location?`), the MOVED step that returned all of `picked_up`'s data again, and the two ping endpoints kept to compare.

**Left**: OFFER is still a public event made safe by its guard, because the dispatcher's endpoints send it (`createDelivery`, and `addDriver`, which offers what's waiting: drivers aren't a machine, so a new one is no step a link could hang on). `passedOn` is still never reset, so once every driver has passed, the delivery waits even with free drivers.

**New problems**: the driver who comes free needs DRIVER_FREE next to OFFER for the same rule (problem 5), and the six driver events (7 transitions) each carry a guard on the caller's identity (ranked change 4).

<!-- diagram delivery -->
```mermaid
stateDiagram-v2
  direction LR
  state "Ready for pickup" as ready_for_pickup
  ready_for_pickup : passedOn
  state "Offered to a driver" as offered
  offered : driver, passedOn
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
  [*] --> ready_for_pickup
  ready_for_pickup --> offered : OFFER [driverFree] / offerToNext
  ready_for_pickup --> offered : DRIVER_FREE from delivery [driverFree] / offerToNext
  offered --> assigned : ACCEPT [isOfferedDriver] / assign
  offered --> offered : DECLINE [isOfferedDriver, driverFree] / offerToNext
  offered --> ready_for_pickup : DECLINE [isOfferedDriver] / passOn
  offered --> offered : NO_ANSWER after 30 seconds [driverFree] / offerToNext
  offered --> ready_for_pickup : NO_ANSWER after 30 seconds / passOn
  assigned --> picked_up : PICK_UP [isAssignedDriver] / pickUp
  picked_up --> delivered : DELIVER [isAssignedDriver] / deliver, sends DRIVER_FREE to delivery
  picked_up --> failed_delivery : FAIL [isAssignedDriver] / fail
  failed_delivery --> returned : RETURN [isAssignedDriver] / giveBack, sends DRIVER_FREE to delivery
  delivered --> [*]
  returned --> [*]
```
<!-- /diagram -->

## Layout

```
README.md                  this
package.json, tsconfig.json, vitest.config.ts   no node_modules: everything resolves from the root's
convex/
  schema.ts                every scenario's tables
  machines.ts              the root's library bound to this schema (machinesFor)
  functions.ts             the guarded mutation and internalMutation
  timers.ts                the one timer mutation
  scenarios.check.ts       compile-time probes
  writes.fixture.ts        a guarded mutation that writes what it's told, for the write-guard tests
  test.setup.ts            convex-test, `advance` that jumps from one due job to the next, `asServer`, `historyOf`
  machineStore/            a copy of the root's machineStore component (codegen writes into it)
  booking/                 states.ts, booking.ts, functions.ts, booking.test.ts
  lobby/                   states.ts, match.ts, player.ts, functions.ts, lobby.test.ts
  publishing/              states.ts, post.ts, revision.ts, functions.ts, publishing.test.ts
  kyc/                     states.ts, kyc.ts, parallel.ts, functions.ts, kyc.test.ts, parallel.test.ts
  dispatch/                states.ts, delivery.ts, functions.ts, dispatch.test.ts
scripts/
  diagrams.ts              docs/diagrams.md and this README's diagrams (--check to verify)
  concurrency.ts           bookings at once, then cancels at once, on a local backend
docs/diagrams.md           every machine, and the linked views
```
