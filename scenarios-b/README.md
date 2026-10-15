# Scenarios B: five real-world machines on v2, and where they break

A stress test of the v2 design (the root's `README.md` and `convex/lib/machine.ts`, unchanged) on five scenarios: a booking with a waitlist, a multiplayer lobby, content publishing, onboarding with KYC, and delivery dispatch. Each is a real schema, real machines, convex-test tests on fake time, compile-time probes and generated diagrams. Where the library couldn't express something, there's a local workaround in this folder and a library change it would need.

```bash
cd scenarios-b
npm run check                      # tsc on convex/ and scripts/, 52 tests, diagrams up to date
npx tsx scripts/diagrams.ts        # rewrite docs/diagrams.md and the diagrams below
npm run dev                        # a local backend on 3260 (CONVEX_AGENT_MODE=anonymous)
npx tsx scripts/concurrency.ts 40 3      # 40 bookings at once for 3 places
npx tsx scripts/subscriptions.ts         # how often a board query runs again per driver ping
```

## Summary

| | Verdict | The pattern it needed |
| --- | --- | --- |
| 6. Booking | Fits with a pattern | Capacity as a guard that counts rows; the waitlist offer as a **follow-up** |
| 7. Lobby and match | Fits with a pattern, and it's the most fragile | Guards over the children's rows; follow-ups to start every player and tell the winner; a parent that **accepts the news** in every state |
| 8. Publishing | Fits with a pattern | Revisions as child rows (`starts`, `sends` via `stage.live`) fit as is; the publish time is a **hand-made timer** in the state's data |
| 9. Onboarding and KYC | Fits with a pattern, at a price | The history state as **data** (`suspended.resume`): the suspension costs 10 transitions, 8 guards and 10 effects. A **second machine on the row** needs 2, 2 and 1, and it's what I'd ship |
| 10. Delivery dispatch | Fits with a pattern; the position doesn't fit | The timeout **hands back** to a waiting state and a follow-up offers the next driver. The position goes on **its own row**, not the state and not the delivery row |

Nothing was a flat "doesn't fit", but two parts didn't fit anywhere in the machine: telling a row the machine has to find (four scenarios), and data that changes every few seconds (dispatch).

### Recurring patterns

- **Follow-ups** (`convex/followUps.ts`). A declared `sends` can only reach an ID that's on the sender's row before the step. The first booking on the waitlist, every ready player, the winner the step's own effect chose and the next waiting delivery aren't, so a follow-up runs after a step enters a state, in the same transaction, and sends ordinary caller events. Four of five scenarios needed one.
- **Caller events only the system should send.** Webhook results, scheduled jobs and follow-ups can't use `receives` (that's only for other machines), so they're caller events, and a generic `send` endpoint built on `eventValidator` takes them from anyone. Each needed a guard that makes it harmless from anyone (OFFER checks the line, WON asks the match, PUBLISH_DUE checks the time). In KYC, the first version let a user send IDENTITY_APPROVED for their own inquiry.
- **Guarded choices between targets**: a booking holds a place or joins the line, a player leaving abandons, finishes or just thins a match, and lifting a suspension goes to one of seven states. The runtime supports a list of transitions; the types refuse it (below), so `choice()` (`convex/workarounds.ts`).
- **Stay-put steps return the whole member again**: a player joining (`seatPlayer` returns `{ host }`), opening a revision on a live post, a ping as a step, the webhook while suspended. `...state` is the natural way to write it, type-checks, and the library refuses it at runtime because it carries `status`.
- **Conditions over other rows are guards that count them**: places taken in a slot, players left in a match, a driver already holding an offer. Correct under concurrency (tested on a real backend, below), because a mutation is serializable. There are no entry or exit effects, so a counter would have to be kept by every way in and out of a state, and nothing would check it was.
- **Absorbing what a link brings.** A link the target refuses throws (`LINK_REJECTED`) and rolls the sender back, so a parent has to accept a child's event in every state the child can send it from, even when there's nothing to do (a match in progress with others still playing), and a child mirrors the parent's rules as its own guards so a refusal comes with a reason (a revision checks its post isn't archived). Scenarios A hit the same thing with its SLA clocks.

### The library gaps, by how often they bit

| # | Gap | Bit | Workaround here | Library change |
| --- | --- | --- | --- | --- |
| 1 | `sends` only reaches an ID on the sender's row, before the step | 4 of 5 (booking, lobby twice, dispatch twice, publishing) | Follow-ups, wired into the endpoints (`sendThen`) and the timer mutation | A `sends` whose target a named, read-only finder returns after the step: one ID, a list (fan-out) or none. Declared, so the manifest, the diagrams and `checkLinks` see it |
| 2 | No events that only the system may send | 5 of 5 (7 events) | A guard on each that makes it safe from anyone; an actor guard for the webhook | `internal: true` events, left out of `eventValidator` so a public endpoint can't take them |
| 3 | A stay-put effect returns the whole member; `...state` passes the types and fails at runtime (`BAD_EFFECT_DATA`) | 4 of 5 | Return every field by hand | Let a stay-put effect return a partial, merged onto the member |
| 4 | A list of transitions (`EVENT: [a, b]`) type-checks to `never` | 3 of 5 | `choice(a, b)`, typed as a union, which loses the check on misspelled options | Map lists through a helper (`type ListCheck<L> = { [I in keyof L]: ... }`) so the tuple stays a tuple. Reproduced and fixed on a ten-line copy of the types |
| 5 | A refused link throws, so the parent must accept everything | 2 of 5 (and scenarios A) | Stay-put "accept the news" transitions; the child mirrors the parent's guard | A link that may be refused (`optional: true`), or a guard on the sender that asks the target |
| 6 | Timers only fire `ms` after entering, to one target | 2 of 5 | Publishing schedules its own job and keeps it in the state; dispatch hands back to a waiting state and a follow-up chooses | `after: { at: (state) => state.publishAt }`, and guarded lists in `after` |
| 7 | No entry or exit effects | 2 of 5 | Every way out of `scheduled` cancels the job itself; capacity is a count, not a counter | `exit` effects per state (the timer already behaves like one) |
| 8 | A step can't hand back what its effect made | 2 of 5 | The endpoint finds the newest player, the tests the newest revision | An effect's `output`, or the IDs `create` made, on `SendResult` |
| 9 | `create` only inserts in the initial state | 1 of 5 | Booking's `requested` state, which lives for one mutation | `create(ctx, fields, { event })`: create, then the first step, in one call |
| 10 | No history states | 1 of 5 | `suspended.resume`, or a second machine on the row | One effect returning a union (the root's open question 5) cuts 7 effects to 1; a history target cuts the rest |
| 11 | Small: `sender.id` is a plain string; `cancelIfPending` isn't exported | 1 of 5 each | A cast; a copy | Type the sender by `from`; export the helper |

### What makes me doubt the design

1. **The machine can't reach rows it doesn't already point at, and the side channel is where the bugs are.** "The first in line", "every child" and "the one my effect just chose" are ordinary, and four of five scenarios needed a follow-up outside the machine. A follow-up only runs where it's wired in, so a plain `machine.send` skips it, and nothing warns. Tested both ways: a cancelled booking's place isn't offered to anyone and new requests keep joining the line; and in the lobby the last player's plain LEAVE finishes the match without telling the winner, who stays `playing` in a finished match and **can't leave either**, because the finished match refuses her PLAYER_LEFT and the refusal rolls her step back. That row is wedged until someone writes to it by hand.
2. **Every outside sender is a public caller.** The only protected way in is `receives`, and only other machines can use it. A webhook, a scheduled job or a follow-up uses `send`, and the generic `send` endpoint takes the same events. Nothing in the types or the runtime tells the author; KYC's self-approval needed a guard someone has to remember.
3. **"A state's data lives in its member" has no answer for data that changes all the time.** Taken literally, a driver's position is `picked_up`'s data, so every ping is a step and bumps the rev: the driver app's DELIVER with `expectedRev` gets `conflict` after three pings (tested). As an app field next to the state it's no step, but it rewrites the row the machine reads, and a dispatcher's board query runs again on every ping (10 of 10 on a real backend). The root's new lint rule, run once on this schema, refuses `deliveries.location?` and suggests the worst of the three: "If one state has it, put it in that state's member of dispatchState".
4. **The type checks are weakest exactly where an agent writes the most code.** Lists of transitions are refused; inside `choice()` a misspelled `gaurd` is accepted and the guard silently disappears; extra keys and `...state` in an effect's return pass the types; a snapshot that keeps a timer passes the types and fails the schema on one path only; cross-machine names are strings.
5. **All-or-nothing links leak each machine's rules into the other.** The match accepts PLAYER_LEFT in progress with nothing to do (and still writes its row and bumps its rev). The revision repeats the post's "not archived" rule. Every new parent state needs a look at every child event, or a child's step starts throwing.

None of this says the core idea is wrong. The union-per-state schema caught real mistakes (one in the first draft: a send via `stage.lastLive` from a state that only has `live`), the write guard refused every direct state write I tried, timers in state data made stale deliveries a non-issue in four scenarios, and capacity under real concurrency was right every time. The gaps are at the edges: other rows, outside senders and fast-changing data.

## Checks

- `npm run check`: `tsc --noEmit` on `convex/` and on `scripts/`, then 52 tests in 6 files, then `docs/diagrams.md` and the diagrams in this README up to date.
- `convex/scenarios.check.ts`: 18 `@ts-expect-error` probes, each checked to fail for the reason it states (with the directive removed, every error message was read), plus the one that should fail and doesn't (a misspelled option in a `choice()` member).
- On a local backend (`convex-local-backend` precompiled-2026-10-06, port 3260), because convex-test runs mutations one at a time:
  - `scripts/concurrency.ts`: 40 bookings at once for 3 places gave 3 held and 37 waitlisted, twice; 100 for 10 gave 10 and 90. With a temporary `console.log` in `placeFree`, 10 bookings one after another ran the guard 10 times and 40 at once ran it 82 times, so they did race, conflict and retry, and still never overbooked.
  - `scripts/subscriptions.ts`: a board query over the deliveries on the road ran again 10 times for 10 pings written to the delivery row, and 0 times for 10 pings on their own table, though what it returned didn't change.
- The root's lint rules (`eslint-rules/`), run once on this folder with a throwaway config (the root's config ignores `scenarios-*`): one error, `deliveries.location`, the optional field kept on purpose for the comparison.

## 6. Booking

**The story.** A customer asks for a place in a time slot. If one's free and nobody's waiting, it's held for 10 minutes while they pay; if not, they join the waitlist. Paid means confirmed, then checked in and completed, or a no-show once the slot has started; a hold, an offer or a paid place can be cancelled. When a place frees up (a cancel, or a hold or offer running out), the first booking in line is offered it for 15 minutes.

**The union** (`convex/booking/states.ts`, on `bookings.state`):

```ts
export const bookingState = v.union(
  v.object({ status: v.literal("requested") }), // for one mutation: create, then REQUEST
  v.object({ status: v.literal("held"), timer: machineTimer }),
  v.object({ status: v.literal("waitlisted"), joinedAt: v.number() }),
  v.object({ status: v.literal("offered"), offeredAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("confirmed"), paymentId: v.string(), paid: v.number() }),
  v.object({ status: v.literal("checked_in"), paymentId: v.string(), checkedInAt: v.number() }),
  v.object({ status: v.literal("completed"), paymentId: v.string(), completedAt: v.number() }),
  v.object({ status: v.literal("no_show"), paymentId: v.string(), markedAt: v.number() }),
  v.object({ status: v.literal("cancelled"), refunded: v.number(), cancelledAt: v.number() }),
  v.object({ status: v.literal("expired"), lapsed: v.union(v.literal("hold"), v.literal("offer")) }),
);
// bookings: { slotId, customer, state: bookingState, stateRev }
//   .index("by_slot_status", ["slotId", "state.status", "state.joinedAt"])  // the line, in order
```

**The machine** (`convex/booking/booking.ts`, abridged):

```ts
groups: {
  cancellable: { states: ["held", "waitlisted", "offered", "confirmed"],
                 on: { CANCEL: { to: "cancelled", effect: "cancel" } } },
},
states: {
  requested: { on: { REQUEST: choice(
    { to: "held", guard: ["placeFree", "nobodyWaiting"] },
    { to: "waitlisted", effect: "joinWaitlist" },
  ) } },
  held: { after: { ms: HOLD_MS, to: "expired", effect: "expireHold" },
          on: { PAY: { to: "confirmed", effect: "confirm" } } },
  waitlisted: { on: { OFFER: { to: "offered", guard: ["placeFree", "firstInLine"], effect: "offerPlace" } } },
  offered: { after: { ms: OFFER_MS, to: "expired", effect: "lapseOffer" },
             on: { PAY: { to: "confirmed", effect: "confirm" } } },
  // confirmed, checked_in, and four final states
},
// guards: placeFree counts held, offered, confirmed and checked_in for the slot.

// Outside the machine: a place that frees up goes to the line.
onEnter("booking", ["cancelled", "expired"], async (ctx, id) => {
  const freed = (await ctx.db.get("bookings", id as Id<"bookings">))!;
  await offerFreedPlaces(ctx, freed.slotId); // OFFER to the first in line until it's refused
});
```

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
    held : timer
    state "Waitlisted" as waitlisted
    waitlisted : joinedAt
    state "Offered a place" as offered
    offered : offeredAt, timer
    state "Confirmed" as confirmed
    confirmed : paymentId, paid
  }
  note right of cancellable : Can be cancelled
  [*] --> requested
  cancellable --> cancelled : CANCEL / cancel
  requested --> held : REQUEST [placeFree, nobodyWaiting]
  requested --> waitlisted : REQUEST / joinWaitlist
  held --> confirmed : PAY / confirm
  held --> expired : after 600 s / expireHold
  waitlisted --> offered : OFFER [placeFree, firstInLine] / offerPlace
  offered --> confirmed : PAY / confirm
  offered --> expired : after 900 s / lapseOffer
  confirmed --> checked_in : CHECK_IN / checkIn
  confirmed --> no_show : NO_SHOW [slotStarted] / markNoShow
  checked_in --> completed : COMPLETE / complete
  completed --> [*]
  no_show --> [*]
  cancelled --> [*]
  expired --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern** (capacity as a counting guard, the waitlist offer as a follow-up). The lifecycle, the two timers and capacity fit as is. Capacity is a guard over a count of other rows, and it's right under real concurrency: 40 requests at once for 3 places hold exactly 3 (the guard ran 82 times, so they conflicted and retried). Offering the place to the first in line doesn't fit: the target is a sibling the machine has to find.

**What was awkward**

- The waitlist offer is a follow-up, so it isn't in the manifest or the diagram, and a plain `booking.send` skips it. Tested: a cancel through `booking.send` leaves the place free, nobody's offered it, and a new request still joins the line (`nobodyWaiting` sees the line). OFFER's guards are what keep it right: it's a caller event, so anyone can send it, and it's refused unless a place is free and this booking is first.
- REQUEST is a choice (`held` or `waitlisted`), which the library's types refuse as a list, so `choice()`.
- `create` only inserts in the initial state, so a booking is created in `requested` and REQUEST moves it on, in the same mutation. The `requested` member exists for nobody to see.
- The follow-up keys on the state entered, not the step: "a step that frees a place" is "entered cancelled or expired", which also fires for leaving the waitlist (harmless, OFFER is refused).
- A counter of places on the slot would read less than a count, but it needs every way in and out of four states to keep it, and there are no entry or exit effects to hang that on.
- `slotStarted` reads `Date.now()`. Right in a mutation; an `inspect` subscription won't flip when the slot starts.

**Library changes wanted**: a finder-based `sends` (gap 1: `{ machine: "booking", event: "OFFER", to: { find: "firstWaitlisted" } }`), internal events (gap 2, for OFFER), list types (gap 4), and create-then-step (gap 9).

**Agent-proofing**

- Optional fields an agent would add: `holdExpiresAt?`, `waitlistPosition?`, `paymentId?` and `offeredAt?` on the booking. The union makes each one a state's data. Nothing in the library stops an agent adding one anyway: the write guard only covers machine fields. The root's new lint rule would (it ignores `scenarios-*`; run once on this schema, it flagged the only optional field next to a state union, in dispatch).
- Direct state writes: the waitlist code is where an agent would write `patch("bookings", next._id, { state: { status: "offered", ... } })`. Caught: a compile error (`"state belongs to a machine: use its send()"`) and, past a cast, `STATE_WRITE_OUTSIDE_MACHINE` (tested).
- Not caught: a new endpoint calling `booking.send` instead of `sendThen` (silently skips the offer, tested), `booking.create` without REQUEST (a booking stuck in `requested`), and a slot counter that drifts (app data).

## 7. Multiplayer lobby and match

**The story.** A match is a lobby until it starts. Players join and leave; the first one in hosts, and if the host leaves the next to have joined takes over. When everyone's ready, the host starts a 10-second countdown, which anyone leaving cancels. The match runs until one player is left, who wins. Players are child rows with a machine of their own.

**The unions** (`convex/lobby/states.ts`):

```ts
export const matchPhase = v.union(              // matches.phase
  v.object({ status: v.literal("empty") }),
  v.object({ status: v.literal("waiting"), host: v.id("players") }),
  v.object({ status: v.literal("countdown"), host: v.id("players"), timer: machineTimer }),
  v.object({ status: v.literal("in_progress"), startedAt: v.number() }),
  v.object({ status: v.literal("finished"), winner: v.id("players"), finishedAt: v.number() }),
  v.object({ status: v.literal("abandoned"), abandonedAt: v.number() }),
);
export const playerSeat = v.union(              // players.seat
  v.object({ status: v.literal("joined") }),
  v.object({ status: v.literal("ready") }),
  v.object({ status: v.literal("playing") }),
  v.object({ status: v.literal("won"), wonAt: v.number() }),
  v.object({ status: v.literal("left"), leftAt: v.number() }),
);
```

**The machines** (`convex/lobby/match.ts`, `convex/lobby/player.ts`, abridged):

```ts
// match
waiting: { on: {
  JOIN: { guard: "hasRoom", effect: "seatPlayer", starts: "player" },   // stays waiting
  START: { to: "countdown", guard: ["isHost", "enoughPlayers", "everyoneReady"], effect: "startCountdown" },
  PLAYER_LEFT: choice(
    { to: "abandoned", guard: "nobodyLeft", effect: "abandon" },
    { effect: "passHost" },                                              // stays, maybe a new host
  ),
} },
countdown: { after: { ms: COUNTDOWN_MS, to: "in_progress", effect: "startMatch" },
             on: { PLAYER_LEFT: choice({ to: "abandoned", ... }, { to: "waiting", effect: "passHost" }) } },
in_progress: { on: { PLAYER_LEFT: choice(
  { to: "finished", guard: "oneLeft", effect: "finish" },
  { label: "Others still playing" },   // a refused link would roll the leave back, so accept it
) } },

// player
groups: { inMatch: { states: ["joined", "ready", "playing"],
  on: { LEAVE: { to: "left", effect: "leave", sends: { machine: "match", event: "PLAYER_LEFT", to: "matchId" } } } } },

// Outside the machines: the fan-out and the winner.
onEnter("match", ["in_progress"], async (ctx, id) => { /* MATCH_STARTED to every ready player */ });
onEnter("match", ["finished"], async (ctx, id) => { /* WON to phase.winner */ });
```

<!-- diagram match -->
```mermaid
stateDiagram-v2
  direction LR
  state "Empty" as empty
  state "Waiting for players" as waiting
  waiting : host
  state "Counting down" as countdown
  countdown : host, timer
  state "In progress" as in_progress
  in_progress : startedAt
  state "Finished" as finished
  finished : winner, finishedAt
  state "Abandoned" as abandoned
  abandoned : abandonedAt
  [*] --> empty
  empty --> waiting : JOIN / seatHost, starts a player
  waiting --> waiting : JOIN [hasRoom] / seatPlayer, starts a player
  waiting --> countdown : START [isHost, enoughPlayers, everyoneReady] / startCountdown
  waiting --> abandoned : PLAYER_LEFT from player [nobodyLeft] / abandon
  waiting --> waiting : PLAYER_LEFT from player / passHost
  countdown --> abandoned : PLAYER_LEFT from player [nobodyLeft] / abandon
  countdown --> waiting : PLAYER_LEFT from player / passHost
  countdown --> in_progress : after 10 s / startMatch
  in_progress --> finished : PLAYER_LEFT from player [oneLeft] / finish
  in_progress --> in_progress : PLAYER_LEFT from player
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
  ready --> playing : MATCH_STARTED [matchStarted]
  playing --> won : WON [isWinner] / win
  won --> [*]
  left --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern** (guards over the children, follow-ups for the fan-out and the winner, a parent that accepts the news), and it's the most fragile of the five. The countdown fits as is: leaving `countdown` drops its timer, so a late delivery finds nothing to fire (tested). Host transfer fits: the leaving player's row is saved before the link runs, so `passHost` sees who's left. "Ends when one is left" is a guard that counts the children's rows, and it works. What doesn't fit is the match telling its players: every ready player, and the winner its own `finish` effect just chose.

**What was awkward**

- The fan-out and the winner are follow-ups, so MATCH_STARTED and WON are caller events, guarded by asking the match ("The match hasn't started.", "someone else won it"), and missing from the diagrams.
- A plain `player.send` for the last LEAVE skips the follow-up. Tested: the match finishes, the winner stays `playing`, and her own LEAVE then throws `LINK_REJECTED` because the finished match refuses PLAYER_LEFT. She's stuck in a finished match with no way out through the machine.
- `in_progress` has to take PLAYER_LEFT even when there's nothing to do, so it has a stay-put transition with no effect that writes the row and bumps `phaseRev` per leave.
- `won` is a state of its own so a winner can't LEAVE a finished match (the match would refuse, and roll the leave back).
- JOIN can't hand back the new player's ID: `send` returns from, to and the links, so the endpoint finds the newest player by index.
- PLAYER_LEFT is a choice in each of three states, so three `choice()`s.
- `seatPlayer` stays put, so it returns `{ host: state.host }` again.

**Library changes wanted**: a finder-based `sends` with fan-out (gap 1: MATCH_STARTED to every ready player, WON to `phase.winner` after the step), links that may be refused (gap 5), an effect's output on `SendResult` (gap 8), list types (gap 4), partial returns for stay-put (gap 3).

**Agent-proofing**

- Optional fields an agent would add: `isHost?: boolean` on players, `hostId?`, `countdownEndsAt?` and `winnerId?` on matches. The union has `host` only while waiting or counting down, and `winner` only once finished, so "a running match has no host" can't be broken.
- Direct state writes: handing the host over with `patch("matches", id, { phase: { status: "waiting", host } })`, or readying a player by writing `seat`. Both caught, at compile time and at runtime (tested).
- Not caught: `player.send` in place of `sendThen` (wedges the winner, tested), and a new match state that forgets to accept PLAYER_LEFT (every leave from that state throws). Sending MATCH_STARTED or WON early is refused by their guards (tested).

## 8. Content publishing

**The story.** A post is what readers see. Its content lives in revisions: a draft is submitted for review, then published now or scheduled days ahead, and rescheduling moves the time. Editing a published post starts a new draft revision from the live one, and when that's published it replaces the live one, which is marked superseded. A post can be unpublished, republished and archived.

**The unions** (`convex/publishing/states.ts`):

```ts
export const postStage = v.union(               // posts.stage
  v.object({ status: v.literal("draft") }),
  v.object({ status: v.literal("published"), live: v.id("revisions"), publishedAt: v.number() }),
  v.object({ status: v.literal("unpublished"), lastLive: v.id("revisions"), unpublishedAt: v.number() }),
  v.object({ status: v.literal("archived"), archivedAt: v.number() }),
);
export const revisionState = v.union(           // revisions.state; title and body are app data
  v.object({ status: v.literal("draft") }),
  v.object({ status: v.literal("in_review"), submittedAt: v.number() }),
  // Not a machineTimer: it fires at a chosen time, not `ms` after entering.
  v.object({ status: v.literal("scheduled"), publishAt: v.number(), job: v.id("_scheduled_functions") }),
  v.object({ status: v.literal("published"), publishedAt: v.number() }),
  v.object({ status: v.literal("superseded"), publishedAt: v.number(), supersededAt: v.number() }),
  v.object({ status: v.literal("discarded"), discardedAt: v.number() }),
);
```

**The machines** (`convex/publishing/post.ts`, `convex/publishing/revision.ts`, abridged):

```ts
// post
published: { on: {
  REVISION_PUBLISHED: { to: "published", effect: "goLive",
    sends: { machine: "revision", event: "SUPERSEDED", to: "stage.live" } },  // the old live one
  EDIT: { guard: "noOpenRevision", effect: "openRevision", starts: "revision" }, // stays published
  UNPUBLISH: { to: "unpublished", effect: "unpublish" },
} },

// revision
scheduled: { on: {
  SCHEDULE: { to: "scheduled", guard: "inFuture", effect: "schedule" },          // cancels, schedules again
  UNSCHEDULE: { to: "in_review", effect: "unschedule" },                          // cancels
  PUBLISH: { to: "published", guard: "postOpen", effect: "publish", sends: toPost },
  PUBLISH_DUE: { to: "published", guard: ["isDue", "postOpen"], effect: "publish", sends: toPost },
} },
// effects
schedule: async (ctx, { id, state, event }) => {
  if (state.status === "scheduled") await cancelIfPending(ctx, state.job);
  const job = await ctx.scheduler.runAt(event.publishAt, publishDue, { revisionId: id, publishAt: event.publishAt });
  return { publishAt: event.publishAt, job };
},
// isDue: the delivery's publishAt is still the state's, and it's time.
```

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
  open --> archived : ARCHIVE / archive
  draft --> published : REVISION_PUBLISHED from revision / goLive
  draft --> draft : EDIT [noOpenRevision] / startOver, starts a revision
  published --> published : REVISION_PUBLISHED from revision / goLive, sends SUPERSEDED to revision
  published --> published : EDIT [noOpenRevision] / openRevision, starts a revision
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
  state "Draft" as draft
  state "In review" as in_review
  in_review : submittedAt
  state "Scheduled" as scheduled
  scheduled : publishAt, job
  state "Published" as published
  published : publishedAt
  state "Superseded" as superseded
  superseded : publishedAt, supersededAt
  state "Discarded" as discarded
  discarded : discardedAt
  [*] --> draft
  draft --> in_review : SUBMIT / submit
  draft --> discarded : DISCARD / discard
  in_review --> draft : REQUEST_CHANGES
  in_review --> published : PUBLISH [postOpen] / publish, sends REVISION_PUBLISHED to post
  in_review --> scheduled : SCHEDULE [postOpen, inFuture] / schedule
  scheduled --> scheduled : SCHEDULE [inFuture] / schedule
  scheduled --> in_review : UNSCHEDULE / unschedule
  scheduled --> published : PUBLISH [postOpen] / publish, sends REVISION_PUBLISHED to post
  scheduled --> published : PUBLISH_DUE [isDue, postOpen] / publish, sends REVISION_PUBLISHED to post
  published --> superseded : SUPERSEDED from post / supersede
  superseded --> [*]
  discarded --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern** (a hand-made timer in the state's data). The revision replacing the live one fits as is: the post's step sends SUPERSEDED via `stage.live`, read off the row as it was before the step, so it reaches the old revision while the post now points at the new one, all in one transaction (tested, from `published` and from `unpublished`). The scheduled publish doesn't fit the library's timers, which fire `ms` after entering a state: it's a job the effect schedules, kept in the state's data, cancelled by every way out, with a guard that refuses a delivery for a time that was changed (tested: three days, rescheduled to five, nothing on day three, published on day five).

**What was awkward**

- The hand-made timer is the library's timer again, by hand: the job ID in the state, `cancelIfPending` (not exported, so copied), the stale check (`isDue` compares the delivery's `publishAt` with the state's), and PUBLISH_DUE as a caller event. It has no `stuck`, so when its guard refuses, nothing says so.
- Archiving the post can't reach a scheduled revision (a child it would have to find), so the job runs, `postOpen` refuses, and the revision says "scheduled" for a time that's passed, for good (tested).
- `postOpen` on the revision repeats the post's rule: without it, PUBLISH on an archived post's revision would throw `LINK_REJECTED` instead of being refused with a reason.
- EDIT stays `published`, so `openRevision` returns `{ live, publishedAt }` unchanged, and can't hand back the new revision's ID.
- `goLive` casts `sender.id` to `Id<"revisions">`: a sender's ID is a plain string.
- The first draft of the post had a bug the types caught: one helper built SUPERSEDED with `to: "stage.live" | "stage.lastLive"`, and the check said `published` has no `lastLive`. And a never-published post whose only revision was discarded had no way forward until `draft` took EDIT too.
- The content (`title`, `body`) is app data, so "only a draft can be edited" is the endpoint's rule, not the machine's.

**Library changes wanted**: timers at a time from the state (gap 6: `after: { at: (state) => state.publishAt }` would delete the job field, `cancelIfPending`, `isDue`, PUBLISH_DUE and the `publishDue` mutation), exit effects (gap 7), a finder-based `sends` (gap 1, for archive to discard open revisions), a typed `sender`, partial returns for stay-put (gap 3), and a way to say an app field is frozen in some states.

**Agent-proofing**

- Optional fields an agent would add: `liveRevisionId?`, `publishedAt?`, `scheduledFor?` and `scheduledJobId?` on the post. The unions put `live` only in `published` and the time and job only in `scheduled`.
- Direct state writes: rescheduling by writing `state.publishAt`. Caught, at compile time and at runtime (tested), and worth catching: it would leave the old job armed and never arm the new time.
- Not caught: editing a live revision's `body` from any guarded mutation other than `editRevision` (tested: it changes the live content), a new way out of `scheduled` that forgets to cancel the job (the stale check keeps it harmless), and `revision.create` from an endpoint while one is open (`noOpenRevision` only guards EDIT).

## 9. Onboarding and KYC

**The story.** A new user verifies their email with a magic link that works for 15 minutes and can be resent three times. Then an identity check with an outside provider, whose webhook says verified or rejected; a rejection can be appealed once, and an admin decides. An admin can suspend the user from any state, and lifting the suspension returns them to the state they were in: XState's history state.

**The union** (`convex/kyc/states.ts`, on `users.kyc`). Each state is declared once and used twice, so `suspended` can hold any of them:

```ts
const emailUnverified = v.object({ status: v.literal("email_unverified"), token: v.string(), resends: v.number() });
const linkExpired = v.object({ status: v.literal("link_expired"), resends: v.number() });
const emailVerified = v.object({ status: v.literal("email_verified"), verifiedAt: v.number() });
const identityPending = v.object({ status: v.literal("identity_pending"), inquiryId: v.string() });
const verified = v.object({ status: v.literal("verified"), inquiryId: v.string(), verifiedAt: v.number() });
const rejected = v.object({ status: v.literal("rejected"), inquiryId: v.string(), reason: v.string(), appealed: v.boolean() });
const appeal = v.object({ status: v.literal("appeal"), inquiryId: v.string(), reason: v.string(), message: v.string() });

/** Any state a suspension can interrupt, as it was, without its timer. */
export const resumable = v.union(emailUnverified, linkExpired, emailVerified, identityPending, verified, rejected, appeal);

export const kycState = v.union(
  emailUnverified.extend({ timer: machineTimer }),
  linkExpired, emailVerified, identityPending, verified, rejected, appeal,
  // The history state, as data.
  v.object({ status: v.literal("suspended"), reason: v.string(), suspendedAt: v.number(), resume: resumable }),
);
```

**The machine** (`convex/kyc/kyc.ts`, abridged):

```ts
const lift = <S extends Resumable["status"]>(status: S) =>
  ({ to: status, guard: ["isAdmin", `was_${status}`], effect: `resume_${status}`, label: "Lift" }) as const;

groups: { active: { states: [/* the seven */],
  on: { SUSPEND: { to: "suspended", guard: "isAdmin", effect: "suspend" } } } },   // copies the state into `resume`
states: {
  identity_pending: { on: {
    IDENTITY_APPROVED: { to: "verified", guard: ["fromProvider", "sameInquiry"], effect: "approve" },
    IDENTITY_DECLINED: { to: "rejected", guard: ["fromProvider", "sameInquiry"], effect: "decline" },
  } },
  suspended: { on: {
    LIFT: choice(lift("email_unverified"), lift("link_expired"), lift("email_verified"),
                 lift("identity_pending"), lift("verified"), lift("rejected"), lift("appeal")),
    // The webhook can land while suspended: it updates `resume`, or the result is lost.
    IDENTITY_APPROVED: { guard: ["fromProvider", "resumesPending"], effect: "approveWhileSuspended" },
    IDENTITY_DECLINED: { guard: ["fromProvider", "resumesPending"], effect: "declineWhileSuspended" },
  } },
  // ...
},
// resume_verified, resume_rejected, ...: each returns its state's data out of `resume`.
```

<!-- diagram kyc -->
```mermaid
stateDiagram-v2
  direction LR
  state "Suspended" as suspended
  suspended : reason, suspendedAt, resume
  state active {
    state "Email not verified" as email_unverified
    email_unverified : token, resends, timer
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
  email_unverified --> link_expired : after 900 s / expireLink
  link_expired --> email_unverified : RESEND [canResend] / sendLink
  email_verified --> identity_pending : START_IDENTITY / startIdentity
  identity_pending --> verified : IDENTITY_APPROVED [fromProvider, sameInquiry] / approve
  identity_pending --> rejected : IDENTITY_DECLINED [fromProvider, sameInquiry] / decline
  rejected --> appeal : APPEAL [canAppeal] / appeal
  appeal --> verified : UPHOLD_APPEAL [isAdmin] / upholdAppeal
  appeal --> rejected : DENY_APPEAL [isAdmin] / denyAppeal
  suspended --> email_unverified : LIFT [isAdmin, was_email_unverified] / resume_email_unverified
  suspended --> link_expired : LIFT [isAdmin, was_link_expired] / resume_link_expired
  suspended --> email_verified : LIFT [isAdmin, was_email_verified] / resume_email_verified
  suspended --> identity_pending : LIFT [isAdmin, was_identity_pending] / resume_identity_pending
  suspended --> verified : LIFT [isAdmin, was_verified] / resume_verified
  suspended --> rejected : LIFT [isAdmin, was_rejected] / resume_rejected
  suspended --> appeal : LIFT [isAdmin, was_appeal] / resume_appeal
  suspended --> suspended : IDENTITY_APPROVED [fromProvider, resumesPending] / approveWhileSuspended
  suspended --> suspended : IDENTITY_DECLINED [fromProvider, resumesPending] / declineWhileSuspended
```
<!-- /diagram -->

**The other way** (`convex/kyc/parallel.ts`, on a `members` table): suspension is a second machine on the row, `access: active | suspended`, so suspending never moves onboarding, and lifting is one transition. Every step a user takes carries an `active` guard that reads the other field, as XState's parallel regions would with `in()`. Its diagram is in `docs/diagrams.md`.

```ts
email_verified: { on: { START_IDENTITY: { to: "identity_pending", guard: "active", effect: "startIdentity" } } },
identity_pending: { on: {
  // No `active`: the provider's result lands while suspended. No copy, no second index.
  IDENTITY_APPROVED: { to: "verified", guard: ["fromProvider", "sameInquiry"], effect: "approve" },
} },
// access
suspended: { on: { LIFT: { to: "active", guard: "isAdmin" } } },
// guard
active: async (ctx, { id }) => (await ctx.db.get("members", id))!.access.status === "active",
```

**Verdict: fits with a pattern, and the pattern is the question.**

- *History as data* works (tested from four states: the data comes back as it was, the link gets a fresh timer, and a result that landed meanwhile is kept), but it costs, per state it can return to, a LIFT branch, a `was_*` guard and a `resume_*` effect (7 of each, counted by a test), plus a second copy of every transition that must still work while suspended (the webhook) and a second index to find a user by the remembered inquiry. Adding a state means adding all of that by hand, and a missing LIFT branch is a runtime refusal, not a compile error.
- *A second machine on the row* is a fifth of the rules: the suspension costs 2 transitions, 2 guards and 1 effect (plus `active` on 4 user steps), where history as data costs 10 transitions, 8 guards and 10 effects. The webhook copies and the second index disappear. The price is a guard on every user step, and nothing checks a new one has it. It also answers differently: the link's timer keeps running while suspended (it can expire), where history-as-data drops the timer and gives a fresh 15 minutes on lift, as XState's history state would on re-entry.

Is it acceptable? For this scenario I'd ship the second machine: a suspension is about what the user may do, not where onboarding is, and the parallel version says so. History-as-data is acceptable for a handful of states, and it's the only option when the interrupted states must really stop (their timers, their webhooks). It would want library support past that.

**What was awkward**

- The webhook's events are caller events, so the public `send` endpoint takes them. The first version let a user send IDENTITY_APPROVED for their own inquiry; `fromProvider` (an actor guard) now refuses it (tested). Nothing flagged it.
- `suspend` must drop the timer from the snapshot. `resume: state` type-checks (an extra `timer` is fine to TypeScript), and only the schema refuses it on write, and only when suspended from `email_unverified` (tested by swapping the effect for that one line).
- The guard picks the LIFT branch, but the types can't carry that into the effect, so `resumeAs` checks again and casts.
- RESEND goes back into `email_unverified` (a `to`, not a stay), because that's how a timer restarts: the old job is cancelled and a new one armed (tested). A stay-put step keeps the old deadline.

**Library changes wanted**: one effect that returns a union (the root's open question 5) would cut the 7 `resume_*` effects to one; a built-in history target (`LIFT: { to: "$history" }` with the remembered member kept by the library) would cut the branches and guards too. Internal events (gap 2) for the webhook. For the parallel version, a way to say "these transitions need the `access` machine in `active`" once, rather than per transition.

**Agent-proofing**

- Optional fields an agent would add: the classic `suspended?: boolean`, `suspendedReason?`, `previousStatus?`, `emailToken?` and `inquiryId?` on users. The union holds each one in its state, and `resume` replaces `previousStatus` with the whole state, typed. The write guard doesn't stop a new optional app field (tested: app fields write freely).
- Direct state writes: suspending or lifting by writing `kyc` (or putting `resume` back), and touching `kycRev`. Caught, at compile time and at runtime (tested).
- Not caught: a public endpoint exposing the webhook's events (only the actor guard stops it), the timer in the snapshot (only the schema, on one path), a new state left out of the `active` group (it just can't be suspended), and in the parallel version a new user step without `active`.

## 10. Delivery dispatch

**The story.** An order is ready for pickup. It's offered to a free driver for 30 seconds; a decline or no answer moves it to the next driver, and if nobody's left it waits until a driver comes free. An accepted delivery is picked up, then delivered, or fails and goes back to the shop. While it's on the road, the driver's app reports its position every few seconds.

**The union** (`convex/dispatch/states.ts`, on `deliveries.dispatch`):

```ts
export const dispatchState = v.union(
  // Also where a declined or lapsed offer comes back to: a timer can't choose
  // between "the next driver" and "nobody's free".
  v.object({ status: v.literal("ready_for_pickup"), passedOn: v.array(v.id("drivers")) }),
  v.object({ status: v.literal("offered"), driver: v.id("drivers"), passedOn: v.array(v.id("drivers")), timer: machineTimer }),
  v.object({ status: v.literal("assigned"), driver: v.id("drivers") }),
  v.object({ status: v.literal("picked_up"), driver: v.id("drivers"), pickedUpAt: v.number(),
             position: v.object({ lat: v.number(), lng: v.number(), at: v.number() }) }),   // to compare
  v.object({ status: v.literal("delivered"), driver: v.id("drivers"), deliveredAt: v.number() }),
  v.object({ status: v.literal("failed_delivery"), driver: v.id("drivers"), reason: v.string() }),
  v.object({ status: v.literal("returned"), returnedAt: v.number() }),
);
// deliveries: { order, dispatch, dispatchRev, location?: { lat, lng, at } }   // to compare
// driverLocations: { deliveryId, lat, lng, at }                               // what I'd do
```

**The machine** (`convex/dispatch/delivery.ts`, abridged):

```ts
ready_for_pickup: { on: { OFFER: { to: "offered", guard: "driverFree", effect: "offerToNext" } } },
offered: {
  after: { ms: OFFER_MS, to: "ready_for_pickup", effect: "passOn" },    // the driver goes on passedOn
  on: {
    ACCEPT: { to: "assigned", guard: "isOfferedDriver", effect: "assign" },
    DECLINE: { to: "ready_for_pickup", guard: "isOfferedDriver", effect: "passOn" },
  },
},
picked_up: { on: {
  MOVED: { guard: "isAssignedDriver", effect: "move" },                 // a ping as a step, to compare
  DELIVER: { to: "delivered", guard: "isAssignedDriver", effect: "deliver" },
  FAIL: { to: "failed_delivery", guard: "isAssignedDriver", effect: "fail" },
} },

// Outside the machine: back in ready_for_pickup means "offer it on", and a
// driver coming free takes what's waiting.
onEnter("delivery", ["ready_for_pickup"], async (ctx, id) => sendThen(delivery, ctx, id, { type: "OFFER" }, ...));
onEnter("delivery", ["delivered", "returned"], async (ctx) => await offerWaiting(ctx));
```

<!-- diagram delivery -->
```mermaid
stateDiagram-v2
  direction LR
  state "Ready for pickup" as ready_for_pickup
  ready_for_pickup : passedOn
  state "Offered to a driver" as offered
  offered : driver, passedOn, timer
  state "Assigned" as assigned
  assigned : driver
  state "Picked up" as picked_up
  picked_up : driver, pickedUpAt, position
  state "Delivered" as delivered
  delivered : driver, deliveredAt
  state "Delivery failed" as failed_delivery
  failed_delivery : driver, reason
  state "Returned" as returned
  returned : returnedAt
  [*] --> ready_for_pickup
  ready_for_pickup --> offered : OFFER [driverFree] / offerToNext
  offered --> assigned : ACCEPT [isOfferedDriver] / assign
  offered --> ready_for_pickup : DECLINE [isOfferedDriver] / passOn
  offered --> ready_for_pickup : after 30 s / passOn
  assigned --> picked_up : PICK_UP [isAssignedDriver] / pickUp
  picked_up --> picked_up : MOVED [isAssignedDriver] / move
  picked_up --> delivered : DELIVER [isAssignedDriver] / deliver
  picked_up --> failed_delivery : FAIL [isAssignedDriver] / fail
  failed_delivery --> returned : RETURN [isAssignedDriver] / giveBack
  delivered --> [*]
  returned --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern** (the timeout hands back to a waiting state, and a follow-up offers it on). The offer, its 30-second timer and the trip fit as is, and a late timer after ACCEPT finds nothing to fire (tested). "Then the next driver" doesn't: `after` takes one transition and no guard can choose between "the next driver" and "nobody's free", so the timer only hands it back and a follow-up sends OFFER, whose guard finds the next driver or leaves it waiting. A driver coming free taking the oldest waiting delivery is another row to find, so another follow-up. One driver is never offered two deliveries at once (tested): `nextDriver` reads the "offered to this driver" range, so two deliveries choosing at the same moment conflict and one chooses again.

**The position.** Three ways, all tested:

| | Each ping | What it costs |
| --- | --- | --- |
| In the state (`picked_up.position`, a stay-put MOVED) | A step | The rev goes up per ping, so the driver app's DELIVER with an `expectedRev` gets `conflict` after three pings. Each ping runs the guards and the effect, and with history on would be a history row |
| Next to the state (`deliveries.location`) | An app write | No step and no rev, but a new version of the row the machine reads: a step that read it in flight conflicts and retries, and every query that read it runs again. On a real backend, a dispatcher's board ran again 10 times for 10 pings, returning the same thing |
| On its own row (`driverLocations`) | A write elsewhere | Nothing touches the delivery. The board ran again 0 times for 10 pings |

What I'd recommend: the third. Convex retries a conflicted mutation, so pings on the delivery row cost latency and work rather than correctness, but every reader of the row pays for every ping, and there are many more readers (the customer, the dispatcher's board, the driver's own `inspect`) than writers. Key it by driver if the position matters between deliveries, and let the tracking page read the delivery and the position separately. The machine only needs the position at the moments it decides something (pick-up, delivery), and those can be event payloads.

**What was awkward**

- The two-outcome timeout: a waiting state that's entered and left in one transaction whenever a driver is free, and a follow-up that's invisible to the diagram.
- `passedOn` grows and is never reset, so once every driver has passed, the delivery waits even with free drivers (tested). A second round is policy the rules don't have; it would be one more choice.
- `move` stays put, so it returns all of `picked_up`'s data again. The first version returned `{ ...state, position }`, which type-checked and threw `BAD_EFFECT_DATA` at runtime (it carries `status`).
- Drivers aren't a machine: `available` is app data the effects keep, which an endpoint can also write.

**Library changes wanted**: guarded lists in `after` (gap 6: "the next driver, or wait"), a finder-based `sends` (gap 1: a freed driver to the oldest waiting delivery), partial returns for stay-put (gap 3), internal events (gap 2, for OFFER). And a word in the design about where fast-changing data goes, since "a state's data lives in its member" invites the worst option.

**Agent-proofing**

- Optional fields an agent would add: `driverId?`, `offerExpiresAt?`, `pickedUpAt?` and `location?` on the delivery. The union puts the driver in every state that has one and the timer only in `offered`. I left `location?` in on purpose, to compare. The root's new lint rule, run on this schema, refuses it and says to put it in `picked_up`'s member, which turns every ping into a step.
- Direct state writes: writing the position into `dispatch`, or assigning a driver by writing it. Caught, at compile time and at runtime (tested).
- Not caught: the ping as a step, because it's the design followed literally; and `drivers.available` drifting from the deliveries' states, since it's app data.

## Layout

```
README.md                  this
package.json, tsconfig.json, vitest.config.ts   no node_modules: everything resolves from the root's
convex/
  schema.ts                every scenario's tables
  machines.ts              the root's library bound to this schema (machinesFor)
  functions.ts             the guarded mutation and internalMutation
  timers.ts                the one timer mutation, which also runs follow-ups
  followUps.ts             workaround: onEnter, runFollowUps, sendThen
  workarounds.ts           workaround: choice()
  scenarios.check.ts       compile-time probes
  writes.fixture.ts        a guarded mutation that writes what it's told, for the write-guard tests
  test.setup.ts            convex-test, and `advance` that jumps from one due job to the next
  history/                 a copy of the root's machineHistory component (codegen writes into it)
  booking/                 states.ts, booking.ts, functions.ts, booking.test.ts
  lobby/                   states.ts, match.ts, player.ts, functions.ts, lobby.test.ts
  publishing/              states.ts, post.ts, revision.ts, functions.ts, publishing.test.ts
  kyc/                     states.ts, kyc.ts, parallel.ts, functions.ts, kyc.test.ts, parallel.test.ts
  dispatch/                states.ts, delivery.ts, functions.ts, dispatch.test.ts
scripts/
  diagrams.ts              docs/diagrams.md and this README's diagrams (--check to verify)
  concurrency.ts           bookings at once, on a local backend
  subscriptions.ts         board re-runs per ping, on a local backend
docs/diagrams.md           every machine, and the linked views
docs/diagrams/             the same as PNGs, for viewing (mermaid-cli: mmdc -i docs/diagrams.md -o docs/diagrams/diagram.md -e png)
```
