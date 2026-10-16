# Scenarios B on v6: less source, the same number of app workarounds

I ported all five scenarios, including both KYC variants, to the unchanged v6 library. Machine files plus endpoints fall from **1,189 to 1,140 code lines**, or **1,110 to 1,066** through the same TypeScript printer. Outside-machine workarounds stay at **five**: `created` removes two child lookups, but deleting `expectedState` moves two checks into endpoints. This is smaller source, not proof of less domain logic: removing dedicated label declarations alone saves 57 lines.

All stories remain expressible. The important qualification is `ignore`: receiver isolation protects the sender, but it also turns receiver implementation bugs into successful sender results. I added a guarded rollback/ignore pattern to preserve the lobby's winner invariant. Publishing still needs its orphan fallback, and even that does not repair every failed notification.

All edits are inside `scenarios-b/`, uncommitted. No library or application schema/index changes. The local backend on 3260/3261 was stopped after verification.

## v2 → v3 → v4 → v5 → v6

Machine counts include state unions and machine files. KYC's shared `states.ts` is counted once under history. The second-machine row is incremental `parallel.ts`, with no appeals and a different suspension timer policy. It is an alternative, not a feature-equivalent replacement.

| Scenario | Machine code lines, v2 → v3 → v4 → v5 → v6 | Endpoint code lines, v2 → v3 → v4 → v5 → v6 | Outside-machine workarounds, v2 → v3 → v4 → v5 → v6 | v6 verdict |
| --- | --- | --- | --- | --- |
| 6. Booking | 169 → 145 → 145 → 149 → **140** | 30 → 29 → 29 → 29 → **32** | 2 → 0 → 0 → 0 → **1** | **Fits with a pattern**: the optional stale-screen check moves to the app |
| 7. Lobby and match | 205 → 169 → 175 → 181 → **180** | 48 → 41 → 42 → 41 → **38** | 4 → 0 → 0 → 1 → **0** | **Fits with a pattern**: active-parent rollback, ended/missing-parent ignore |
| 8. Publishing | 251 → 192 → 193 → 202 → **191** | 39 → 44 → 44 → 44 → **42** | 2 → 0 → 0 → 1 → **0** | **Fits with a pattern**: orphan fallback remains, sender-row read replaces payload |
| 9. KYC, history as data | 290 → 202 → 197 → 203 → **191** | 53 → 47 → 50 → 50 → **50** | 4 → 1 → 2 → 2 → **2** | **Fits with a pattern**: remembered state, explicit restore branches and receipts |
| 9. KYC, second machine | 97 → 89 → 94 → 98 → **92** | Shared endpoint file | 0 → 0 → 0 → 0 → **0** | **Fits with a pattern**: access guards on four user transitions |
| 10. Delivery dispatch | 155 → 149 → 140 → 143 → **132** | 69 → 43 → 49 → 49 → **52** | 3 → 1 → 1 → 1 → **2** | **Fits with a pattern**: state-aware role read, arrival loop and stale-screen check |
| Shared workaround files | 48 → 0 → 0 → 0 → **0** | | | |
| **Total** | **1,215 → 946 → 944 → 976 → 926** | **239 → 204 → 214 → 213 → 214** | **15 → 2 → 3 → 5 → 5** | No rejected fit |

| Scenario | v2 verdict | v3 verdict | v4 verdict | v5 verdict | v6 verdict |
| --- | --- | --- | --- | --- | --- |
| Booking | Pattern | Fits, requested state | As is | As is | Pattern for optional stale-screen check; core lifecycle fits as is |
| Lobby | Fragile pattern | Fits | As is | Child-ID lookup pattern | Lifecycle-dependent link policy pattern |
| Publishing | Pattern | Fits | Orphan fallback | Fallback plus child lookup | Fallback plus sender-row read; child lookup gone |
| KYC history | Expensive pattern | Cheaper pattern | Manual history | Same history pattern | Same history pattern |
| KYC second machine | Pattern | Pattern | Access guards | Same guards | Same guards |
| Dispatch | Pattern; position did not fit | Position on its own table | Row-aware role | ID-based role read | Same read plus app-side stale-screen check |

### Counting honestly

`scripts/measure.ts` was pinned to task-start **HEAD `5bba9a04aa52ac1ae22e08bf2d044b93a44b31d9`** before port edits. Its `scenarios-b/` tree was clean. The script reads only that folder's pinned v5 sources and working v6 sources, using the same file sets, line filter and TypeScript printer as v5. Imports, types and braces count; blanks and comment-only lines do not. v2 through v4 figures and old verdicts are carried forward from the v5 README. Only v5 is recounted here; older runtimes were not re-executed.

Tests, fixtures, generated code, tooling, schema, shared builders/catalog and the library are outside the main totals. Shared schema/catalog/builders are **79/23/8 in v5**, **79/25/8 in v6**. Including them gives **1,299 → 1,252**, down 47. No schema changes were needed, including no change to state unions or application indexes. `...machineTables` continues to import the library's own tables.

| Machine files plus endpoints through the same TypeScript printer | v5 | v6 | Change |
| --- | ---: | ---: | ---: |
| Booking | 162 | 157 | -5 |
| Lobby | 199 | 196 | -3 |
| Publishing | 226 | 215 | -11 |
| KYC history | 240 | 228 | -12 |
| KYC second machine | 96 | 90 | -6 |
| Dispatch | 187 | 180 | -7 |
| **Total** | **1,110** | **1,066** | **-44** |

The printer preserves some multiline object layout. This is a formatting cross-check, not a token count or a canonical semantic size. `measure` also counts **57 → 0 dedicated presentation lines**. Inline state declarations still occupy a line after their label is removed, so they are not counted as removed lines. Against the total raw reduction of 49, the other source changes net **eight extra lines**. There is no page in this test app, so I did not invent replacement UI maps and hide their cost.

The outside-machine convention stays the same: ordinary auth, data queries, the position table and create-then-init are not workarounds. Replacing information or behavior the library used to supply is a workaround. Machine-internal guards and fallback branches are costs, but not counted as outside-machine workarounds.

| Outside-machine fragment | Count, v5 → v6 | Fragment code lines, v5 → v6 |
| --- | --- | --- |
| Booking's optional expected-state comparison | 0 → 1 | 0 → 1 |
| Recover the player JOIN created | 1 → 0 | 3 → 0 |
| Recover the revision EDIT created | 1 → 0 | 3 → 0 |
| Suspended inquiry's second lookup and index | 1 → 1 | 5 → 5 |
| Provider receipts and their table | 1 → 1 | 3 → 3 |
| Offer waiting orders when a non-machine driver arrives | 1 → 1 | 1 → 1 |
| Dispatch's optional expected-state comparison | 0 → 1 | 0 → 1 |
| **Total** | **5 → 5** | **15 → 11** |

These are the same narrow fragments, not whole helper files added to source totals twice. Each stale comparison is one long statement, but expanding its endpoint handler costs **three source lines** and one row read per supplied expectation. Both checks remain optional and transactional. Lobby and publishing now use `result.created.players` / `result.created.revisions`, typed by table, without child queries or ID casts. Birth wrappers also check that init actually created the required child before returning.

## The two worst findings, re-checked

**Lobby: the normal stuck winner stays fixed, with a new local policy pattern.** Public LEAVE and a plain `player.send` both finish the active match and deliver WON atomically. A downstream WON refusal rolls the leave back. A public mutation that catches that error still cannot commit the player's partial leave or its later name edit.

A straight mechanical port would not preserve that invariant: v6's old `ignore` link would swallow the match's downstream WON error, commit the leave and leave an unfinished match. `player.ts` now uses a shared guarded list: `matchActive` selects rollback, otherwise ignore. The extra parent read, guard and three expanded diagram branches are a real v6 cost. A final or missing parent still cannot wedge a leaving player.

An injected empty WON target can still produce a `playing` winner in a finished match. The library cannot prove a dynamic resolver found its intended receiver. The test confirms that player can LEAVE afterward and records the parent's refusal as ignored. This is recovery from deliberately broken wiring, not proof that empty targets are safe.

Evidence: `lobby.test.ts`, the plain-send winner, ended-match escape, active-match nested refusal, mechanical-ignore regression, missing-parent escape, wrong-table target and caught-public-error tests. There is no endpoint follow-up dispatcher.

**KYC: self-approval stays impossible in both variants, including from a public mutation.** Public endpoint validators exclude provider events. `send` requires the internal brand for them in types and at runtime. Deliberately mistaken public mutations, including destructured `send` with a cast, throw `INTERNAL_ONLY`; both users remain `identity_pending`. Internal provider endpoints can approve, but internal code still fails an admin role check without an admin identity.

Evidence: `kyc.test.ts` and `parallel.test.ts` execute the real public builders in `writes.fixture.ts`, not just a fabricated internal ctx. `scenarios.check.ts` separately probes the compiler. Booking PAY retains the same boundary.

## Refusal policies in this port

| Link | v6 policy and reason |
| --- | --- |
| booking → booking OFFER | Ignore: cancellation/expiry stands even if capacity changed or the receiver fails. A failed offer is diagnostic and has no automatic retry. |
| match → player MATCH_STARTED | Ignore: GO is a timer. Successful receivers start; a failed receiver can stay ready. No all-player atomicity is promised. |
| match → player WON | Rollback: finishing the active match and naming its winner must agree. |
| player → match PLAYER_LEFT | Rollback while parent is active, ignore once ended or missing. This preserves both winner atomicity and v2's escape from a finished match. |
| post → revision POST_ARCHIVED | Ignore: archive is authoritative. A broken receiver can leave an open child and needs diagnosis. |
| post → revision SUPERSEDED | **Rollback restored.** v6 permits it below a timer's isolated receiver. Updating the post and retiring its previous revision now agree. |
| revision → post REVISION_PUBLISHED on manual PUBLISH | Rollback: the revision, post and previous revision succeed together. |
| revision → post REVISION_PUBLISHED on PUBLISH_DUE | Ignore, required on the timer's own transition. Keep `postOpen` plus discard fallback. |
| delivery → delivery DRIVER_FREE | Ignore: delivery/return stands even if a waiting order cannot be offered. |

The orphan fallback is **still needed**. Forced internal purge does not cascade. With the real guard, a scheduled orphan becomes `discarded` and spends its timer. With that guard deliberately forced true, it becomes `published` without a post, records `ignored`, and spends its timer. Isolation does not choose a valid business recovery state.

A second fault test throws during SUPERSEDED after writing the old revision's body. That body write and the post's go-live change roll back together, while the timed new revision remains `published`. The post still points at the old revision. The timer has succeeded and is no longer available to `rearmTimer`. The diagnostic is the only recovery lead.

## v5's ten gap assessments, re-tested one by one

These retain the numbering of the earlier gaps that v5 assessed.

| Gap | v6 result | Evidence |
| --- | --- | --- |
| 1. Receiver-typed links | **Partly improved, not closed.** Plain strings fail typing; payload contracts disappear entirely. Any app table's ID still satisfies any resolver, so a player ID can target match. `from.id` remains a string. | Compiling `wrongTarget`, failing `untypedTarget`, runtime LINK_TARGET test with ignore selected; machine-payload definition refusal. |
| 2. State-dependent roles | **Remains.** Caller row types still expose birth fields, not live state. Dispatch and host re-read by typed id. Parallel KYC keeps four active guards. | Driver/other-driver inspect and auth tests, host/guest inspect, suspended-user tests. |
| 3. Refusal and lifecycle recovery | **Partial improvement.** Receiver exceptions now isolate; transitive rollback prohibition is gone. No inbound-reference check/cascade, recovery target or ignored-delivery retry. Orphan fallback remains. | OFFER write-then-throw isolation; forced purge; orphan fault; nested supersession fault; timer effect failure/rearm. |
| 4. Same-kind after renewal | **Deleted API, preserved scenarios.** Self-target is now an error. A stay keeps after; a fired stay-put after is periodic; a refused timer is spent and recorded. Existing at fields supply renewal without new schema data. | Timer regressions, self-target compiler/definition probes, both KYC resend tests and dispatch's fresh second/third deadlines. |
| 5. One sender per event | **Remains.** DISCARD/POST_ARCHIVED and OFFER/DRIVER_FREE still need different names. | Two-sender definition test; generated revision/delivery diagrams. |
| 6. Start cannot create children | **Remains.** Lobby creates empty then JOIN; publishing creates then EDIT then writes draft content, all in one mutation. `created` fixes ID recovery, not birth orchestration. | Start-create compiler probe and endpoint lifecycle tests. |
| 7. History states | **Remains.** Seven SUSPEND edges, seven LIFT targets, eight history guards, two meanwhile-provider branches and the second inquiry lookup/index. | History-size assertion, provider-while-suspended, restore/deadline tests. |
| 8. Shared effect/target correlation | **Remains.** `resumeAnything` still compiles against seven possible targets. Returning the wrong selected kind throws WRONG_STATE and rolls back. | Compiling probe and KYC wrong-branch runtime test; cross-state-spread negative probe. |
| 9. State-dependent app-field immutability | **Remains.** editRevision refuses live edits, but another guarded mutation can patch a published body. | Publishing write test and compiling publishingShortcuts. |
| 10. Clock-only inspect reactivity | **Remains, live-retested.** A real subscription keeps NO_SHOW=false after slot start; an authorised mutation checks the current clock and succeeds. | `scripts/clock-inspect.ts` on 3260. |

Inspect's Proxy deletion is a useful simplification. Required payloads are deterministically `needs_input` with `to: null` until supplied. KYC VERIFY_EMAIL does this, while RESEND runs its real guards; an invalid supplied token type is INVALID_EVENT. No-role inspect is now null, so tests and the real concurrency script use the correct customer/driver identity rather than reading timers anonymously. Timers no longer contain jobState; the branded overdue mutation supplies it.

## The seven older problems still tracked by v5

| Problem | v6 finding |
| --- | --- |
| 1. after re-entry regression | v5's re-entry solution is removed. The three duration/countdown fields already use at and still work. No new application field. |
| 2. Rollback wedged timers | Direct timer links still require ignore. Downstream rollback is now allowed and tested with scheduled supersession. A thrown timer's own effect still retains a failed timer, visible through overdueTimers and recoverable by rearm. An ignored receiver failure spends the sender's timer instead. |
| 3. Ignore was narrow | **Changed deliberately.** Receiver errors and downstream rollback refusals isolate. Wrong target IDs and resolver errors happen in the sender before isolation and still throw. Payload delivery errors disappear with the payload API. Broad swallowing creates the new lobby policy cost. |
| 4. Safety moved to runtime/lint | Public server sends remain type/runtime errors. Wrong receiver table and shared target correlation remain runtime-only. Operator branding is enforced at runtime but missing from its method signatures. |
| 5. Constrained birth/caller rows and string created IDs | Birth and caller-row limits remain. **Created IDs fixed** by typed arrays keyed by table; both endpoint lookup workarounds are gone. `from.id` is still untyped. |
| 6. Provider receipts became app work | **Remains.** identityEvents and transactional dedupe still prevent redelivery. No retention helper or invented local retention policy. |
| 7. Groups gone; history controls | Shared as-const fragments remain, with expanded diagrams. v5's history:false and pruneHistory still work; refused/ignored/purged diagnostics survive. |

Step history remains on for booking, match, player and revision, and off for post, kyc, onboarding, access and delivery. The prune endpoint has no new retention schedule. Normal purge still requires a final state; force remains an operator decision and does not cascade.

## What the deletions cost

| Deletion | Actual cost here |
| --- | --- |
| Re-entry | No new schema field or helper. Remove self-targets from two RESENDs, dispatch's two offered branches, and published → published. Move the existing at fields. The three duration countdowns and publishing's calendar publishAt remain. An app starting with only after would now need deadline data to renew it. |
| Link payloads | Publishing replaces one typed revision payload with a sender-row lookup, ID normalization and missing-sender check: **five additional effect lines**, one extra read. It gets the ID from that typed row. Other four scenarios sent no payload and pay no application-data cost. The receiver depends on the sender's persisted schema instead of a payload contract. |
| Labels/state labels | Saves 57 dedicated code lines here, but diagrams and refusal text now expose raw names such as checked_in and CHECK_IN. No runtime behavior loss. The existing branch-wording gap remains; a real page must own labels and per-branch language. Those maps are not included in this app's LOC because no UI exists. |
| expectedState/stale | **A real behavior loss without a workaround.** A DELIVER from a screen that still showed assigned would be accepted once the row is picked_up. State-based event refusal does not reject that case. I retained both endpoints' optional expectedState fields and app-local stale result, with two comparison patterns and up to two added row reads. |
| Effect runMutation/runQuery | No production callback used them, so no application workaround. New negative probes prove both absent. Receiver delivery goes through declared links. |
| Public implementation | Production code did not use it. Fault-injection tests now capture callbacks through a Vitest-only mock of defineMachine. Deployed machines expose no seam; probes infer callback types through defineMachine's public third parameter. |

The added readonly/freeze rule catches a real nested remembered-state mutation, rolls back and preserves the old KYC state. No scenario relied on mutating callback inputs. The public caught-leave test still proves the rethrow after a step begins writing. Operator wiring adds the internal custom builder to machines.ts, and overdueTimers is now a mutation; no extra production endpoint was needed beyond the existing operator module.

## Still missing, ranked

I rank correctness/recovery first, then breadth and application cost. These are requested library changes, not edits to the root library.

| Rank | Missing behavior | Library change needed |
| --- | --- | --- |
| 1 | **Observable recovery for isolated failures.** A cancel can leave a free slot unoffered; a timed revision can say published while the post disagrees. Lobby needs an extra parent-sensitive policy to keep downstream bugs visible. | Separate returned-refusal and thrown-error policies; provide structured ignored failure codes and a declared recovery/retry outcome. A receiver-only rearm or durable delivery record is needed after the sender's timer is spent. |
| 2 | **Receiver-table and sender-ID typing**, all four linking stories. Payload removal closes payload mismatch by deleting it, not target correctness. | Catalog-aware resolver typing to Id<receiverTable>, and typed from.id keyed by sender. Keep runtime checks. |
| 3 | **Typed live rows in callers**, lobby/dispatch, plus repeated sibling access guards in KYC. | Discriminate birth args from live-row args, exposing the full row/state for live role checks. |
| 4 | **Lifecycle ownership**, especially publishing purge/orphans. | Opt-in parent/child ownership, inbound-reference purge preconditions or declared child cleanup. Force should remain explicit. |
| 5 | **More than one sender per event**, publishing and dispatch. | Permit several sender groups for a single event name, with payload rules appropriate to each group and runtime sender checks. |
| 6 | **Children at birth**, lobby and publishing. | Admit all starts, allocate/insert the parent, then permit declared child creation with its ID, preserving one-transaction rollback and sibling admission. |
| 7 | **Optional compare-and-send**, booking and dispatch. | An opt-in expected state/revision precondition on send, evaluated transactionally, or a documented library helper with a typed stale outcome. The current rejection rules are insufficient. |
| 8 | **Remembered-state restore and selected-target correlation**, KYC. | A typed restore helper or target-discriminated effect contract, with explicit timer restore policy and queryable remembered identity. Keep runtime kind validation. |
| 9 | **State-dependent app-field protection**, publishing. | Opt-in field policies/invariants or immutable content through machine-owned state/events. |
| 10 | **Clock-only readiness hints**, booking. | Return recheckAt metadata or model a scheduled readiness event; document that clock reads alone do not invalidate subscriptions. |
| 11 | **Provider receipt operations**, KYC. | Optional transactional receipt and retention helpers, while keeping ordinary app data a supported approach. |
| 12 | **Operator brand in method types.** Public callers compile despite runtime refusal. | Require StepCtx & InternalCtx on deliver, rearmTimer, overdueTimers and pruneHistory, as purge already does. |

No scenario needs native parallel regions, entry/exit hooks or service invocation. Lobby's 100-player scan limit, bounded revision scans, dispatch's first-20 waiting scan and never-reset passedOn remain demo policies. Unit tests do not prove concurrent driver assignment. The real concurrency runs below cover booking only.

## New problems and tradeoffs in v6

1. **Ignore hides bugs I want to see.** OFFER's injected write-then-throw rolls back the price write, commits cancellation and leaves a waiter stranded. Scheduled supersession's injected throw rolls back the whole post receiver and old-revision write, but commits the new revision's published state. Both return sender success and only write ignored history. This is a meaningful change from v5's thrown-error behavior, not merely stronger isolation. The lobby guard is the smallest local pattern I found that preserves both old guarantees.
2. **A successful timer can leave business work incomplete with no timer to retry.** The operator's overdue list does not include those ignored deliveries. History supplies diagnostics, not a retry queue. The orphan guard only handles a missing/archived parent, not an arbitrary receiver bug.
3. **expectedState moved app complexity back out of the library.** Two checks and their optional stale responses remain outside results.send's validator shape. Direct library send no longer has that contract. The LOC saving from created is partly spent here.
4. **Publishing now reads across the sender's schema.** from.id needs normalization, and goLive performs an extra row read. This is manageable here, but payload deletion is not free typing: the coupling moved into the receiver.
5. **Operator signatures understate their new runtime precondition.** All four public calls deliberately compile in scenarios.check.ts, but the real public fixture returns INTERNAL_ONLY for each. No public/internal bypass was found.
6. **Display words and timer job state disappeared from ordinary inspection.** The raw diagram/refusal names are less readable, and a page now needs operator data to distinguish a failed pending timer. This is an API/display cost, not a lifecycle regression. No-role null also required consumers to stop assuming an object.

I did not benchmark v5 versus v6 latency. v6 introduces nested calls on ignore paths, but the real runs below are correctness checks on one version. No timing claim here is evidence of a speedup or slowdown.

## Checks and evidence

Run from `/Users/m5-mike/dev/me/convex-native-v6/scenarios-b`:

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

- `npm run check`: both TypeScript projects, **98 tests in seven files**, ESLint and generated diagram freshness pass. I also ran `npm run typecheck`, `npm test` and `npm run lint` directly during the port.
- `npm run check:probes`: **41** expected-error directives independently removed, each causing a compiler error on its intended next line. wrongTarget, resumeAnything and publicOperatorsCompile intentionally compile. The temporary audit file is removed afterward.
- `npm run measure`: reproduces the raw/printer/shared/workaround/presentation figures above against pinned v5, without running v5 against v6.
- `npm run diagrams`: regenerates nine machine diagrams and two linked views using the unchanged root renderer. The README blocks and docs/diagrams.md are checked by check.
- Local `convex dev`: deployed and generated code on **3260/3261**; stopped afterward. No schema change in source. The fresh local database installed the existing schema/indexes.
- `concurrency.ts 40 3`: **3 held, 37 waitlisted, 0 other**, 135 ms; then **3 concurrent cancels, 3 offered, 34 waiting**.
- `concurrency.ts 100 10`: **10 held, 90 waitlisted, 0 other**, 507 ms; then **10 concurrent cancels, 10 offered, 80 waiting**. Separate slots, one backend, no version timing comparison.
- `clock-inspect.ts`: real WebSocket subscription stayed at **one update, NO_SHOW=false after slot start**. An unimpersonated call failed the desk role; the authorised desk mutation succeeded using the current clock.
- The first concurrency-script run exposed its old anonymous-inspect assumption after creating/cancelling bookings. I changed the read to each customer's identity, then reran both sizes successfully. This was a harness compatibility failure, not overbooking.
- `git diff --check -- scenarios-b/`: passes. No commits or git mutations, no library changes, and no work in scenarios-a.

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
  [*] --> email_unverified : SIGN_UP (user) / sendFirstLink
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
  [*] --> active : SIGN_UP (user)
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
