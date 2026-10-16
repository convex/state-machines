# Scenarios A on v7

I ported all five scenarios against the unchanged v7 library. All **90 existing tests** pass with two intentional behavior flips, and four added tests bring the suite to **94 tests in 9 files**. Both TypeScript projects, lint, generated diagram sources and measurements pass.

**v7 fixes the serious v6 bug: ignore no longer turns a receiver's programming error into success.** Order expiry and ticket SOLVE now fail atomically. Approval's added fan-out fault test confirms the same behavior across several receivers. Expected refusals still leave the sender committed. No scenario needs a new refusal handler or outside orchestration.

This is a small convergence pass. The nine machine definitions and all production endpoints are unchanged. App code falls **1,325 → 1,320 lines, 0.4%**, entirely from five shared wiring lines removed. Normalized app code falls **1,322 → 1,317, 0.4%**. The two provider-inbox patterns remain. Order and subscription still fit with a pattern; approval, ticket and jobs still fit as is.

All edits are inside `scenarios-a/`, left uncommitted. No library edit, backend, deployment, migration, codegen or provider call was needed.

## Measurements

The baseline is **`092956914cf8fcc1f98461d4e0585e53f3253dc0`**, HEAD before any port edits. I re-pinned `scripts/measure.ts` first. It recounts the committed v6 scenario sources with path-scoped `git show` against the working v7 app. It does not run the old library. The baseline's measurement snapshot preserves v5 at `5bba9a04aa52ac1ae22e08bf2d044b93a44b31d9`, v4 at `8442a6436391127fb9464b791d15c261ef653053`, v3 at `eb21b2059a7188e169649d53140c5ec72e6bb39b`, and the recorded v2 counts. Those older versions were not re-run.

A code line has code after comments and blank lines are removed. Machine files include each scenario's states and machine modules; endpoint/helper files include providers, stock and endpoints. Shared schema, catalog, builders, auth and inbox helper are counted once. Tests, type probes, fixtures, generated code, scripts, diagrams and the library are excluded. File sets and the comment-removal algorithm are unchanged. Normalization strips comments, then formats with Prettier 3.9.10 at 150 columns. These are source counts, not performance measurements.

| Scenario | Total LOC, v2 → v3 → v4 → v5 → v6 → v7 | Outside workaround incidences, v2 → v3 → v4 → v5 → v6 → v7 | v6 → v7 verdict |
| --- | --- | --- | --- |
| Order | 341 → 311 → 316 → 334 → 309 → 309 | 3 → 1 → 1 → 1 → 1 → 1 | Pattern → pattern |
| Subscription | 331 → 297 → 248 → 261 → 245 → 245 | 4 → 1 → 1 → 1 → 1 → 1 | Pattern → pattern |
| Approval | 301 → 251 → 236 → 241 → 235 → 235 | 2 → 0 → 0 → 0 → 0 → 0 | As is → as is |
| Ticket | 257 → 232 → 203 → 215 → 199 → 199 | 3 → 1 → 0 → 0 → 0 → 0 | As is → as is |
| Jobs | 236 → 197 → 196 → 207 → 199 → 199 | 4 → 0 → 0 → 0 → 0 → 0 | As is → as is |
| Five scenarios | 1,466 → 1,288 → 1,199 → 1,258 → 1,187 → 1,187 | 16 → 3 → 2 → 2 → 2 → 2 | |
| Shared infrastructure | 194 → 93 → 133 → 136 → 138 → 133 | | |
| **All app code** | **1,660 → 1,381 → 1,332 → 1,394 → 1,325 → 1,320** | **16 → 3 → 2 → 2 → 2 → 2** | |

“Pattern” means fits with a pattern. “As is” means starts, effects, guards, links, indexed joins and timers express the implemented lifecycle without outside orchestration. These verdicts do not claim plain row fields are protected. The corrected v3 shared count remains 93, not the earlier report's inaccurate 102.

| Scenario | Normalized machine LOC, v6 → v7 | Normalized endpoint/helper LOC, v6 → v7 | Normalized total LOC, v6 → v7 |
| --- | ---: | ---: | ---: |
| Order | 214 → 214 | 95 → 95 | 309 → 309 |
| Subscription | 193 → 193 | 52 → 52 | 245 → 245 |
| Approval | 176 → 176 | 56 → 56 | 232 → 232 |
| Ticket | 170 → 170 | 29 → 29 | 199 → 199 |
| Jobs | 137 → 137 | 62 → 62 | 199 → 199 |
| Shared | | | 138 → 133 |
| **All app code** | **890 → 890** | **294 → 294** | **1,322 → 1,317** |

The five-line saving comes from replacing app-authored custom builders with the catalog's builders. Every direct `returns: machine.results.*` remains. Catalog-built result validators now load successfully through the existing endpoint import graph. Approval still gets child IDs from `created.approvals`.

Outside orchestration remains **two incidences and 20 physical code lines**: order's inbox conditional (1), subscription's conditional (3), shared inbox helper (15), and providerEvents schema declaration (1). No reconciliation service, retry loop or replacement UI map was added or hidden from the counts.

## What changed and which tests flipped

Production wiring now passes Convex's raw `mutation` and `internalMutation` to `defineMachines`. `functions.ts` re-exports the guarded catalog builders, and delivery/operators use `machines.internalMutation`. The two isolated fixture catalogs do the same and type their manually constructed delivery references as internal mutations, like the root fixtures. Test setup has async `asInternal` and `throughInternal`, matching the root helpers; `internalRun` goes through that builder and its failure check.

Exactly **two existing tests flipped**, both in `convex/v6.test.ts`:

1. **Order expiry receiver bug.** The old test expected expiry/restock to commit while fulfillment's notification and scheduled job rolled back. It now requires the order, stock, history and timer rows all to remain unchanged, with no receiver notification or scheduled job. The original expiry job is failed and visible in `overdueTimers`. Fixing the receiver and explicitly rearming completes expiry, fulfillment cancellation and restocking.
2. **Ticket SOLVE receiver bug.** The old test expected `done`, solved lifecycle, met first response, running resolution, and a later resolution breach. It now requires the thrown error and exact rollback of ticket, both clocks' timers and all history. Even the successful first-response link that ran before the broken resolution link is undone. Retrying after fixing the receiver solves the ticket with both clocks met.

Four added tests cover approval fan-out rollback after an earlier successful receiver, the final `to` after an ignore receiver links back, and propagation of injected receiver `LINK_DEPTH` and `LINK_BUDGET` errors. The last two inject structured errors at the real SLA receiver boundary; they do not measure actual link-limit exhaustion. The existing definition test now also rejects an empty transition list. New compile probes require the internal brand on all four operators, reject the removed brand helper/guard, reject public delivery references, require both catalog builders and require `onRefused`.

Expected refusals did **not** flip: overdue payment can still expire when divergent fulfillment refuses; a decided approver still refuses ROUND_CLOSED without undoing the review; a breached SLA still refuses later news without blocking the ticket. The isolated timer → ignore → rollback probe still commits only the timer sender when the downstream agreement is refused with LINK_REFUSED.

**Did any scenario get worse?** None of the intended lifecycle paths did. There is a real availability cost under bugs: a broken SLA now prevents SOLVE, a broken close-round receiver prevents REJECT, and a fulfillment bug keeps unpaid stock reserved until expiry is repaired and rearmed. If the desired contract were “record the human's solve/rejection even when bookkeeping code is broken”, v7 no longer provides that through ignore. These scenarios prefer consistency and a visible error, so I did not add a workaround to restore the old partial success. Refusals require no new handling. Subscription and jobs have no machine links, so refusal-only ignore does not affect their flows.

## 1. Order

**Verdict: fits with a provider-inbox pattern.** Payment and fulfillment still share one row and PLACE starts both. Stock reservation and release remain transactional. CANCEL, CAPTURE_FAILED and RETURNED use rollback; NEVER_PAID uses ignore. Receiver refusal leaves expiry standing, while a receiver bug now fails expiry and preserves reserved stock until operator recovery. The existing manual-cancel bug test still propagates and rolls back.

SHIP still gives `needs_input` until a tracking payload is supplied, even when the payment guard could explain its refusal from row data alone. A draft SHIP event restores that explanation. No production endpoint used the deleted snapshot precondition.

<!-- diagram:links:payment -->
```mermaid
flowchart LR
  payment["payment<br/>orders.paymentState"]
  fulfillment["fulfillment<br/>orders.fulfillmentState"]
  payment -.->|"ORDER_CANCELLED (ignore)"| fulfillment
  payment -.->|"ORDER_CANCELLED (rollback)"| fulfillment
  fulfillment -.->|"RETURNED (rollback)"| payment
```
<!-- /diagram -->

<!-- diagram:payment -->
```mermaid
stateDiagram-v2
  direction LR
  state "awaiting" as awaiting
  state "authorised" as authorised
  authorised : authorisationId
  state "capturing" as capturing
  capturing : authorisationId
  state "captured" as captured
  captured : chargeId, capturedAt
  state "refunding" as refunding
  refunding : chargeId
  state "refunded" as refunded
  refunded : chargeId, refundedAt
  state "voided" as voided
  voided : reason, voidedAt
  [*] --> awaiting : PLACE (customer) / reserve
  awaiting --> authorised : AUTHORISED(authorisationId) (server) / hold
  awaiting --> voided : NEVER_PAID after 30 minutes / expireUnpaid, sends ORDER_CANCELLED to fulfillment (ignore)
  awaiting --> voided : CANCEL (customer) / cancelFree, sends ORDER_CANCELLED to fulfillment (rollback)
  authorised --> capturing : WINDOW_CLOSED after 30 minutes / requestCapture
  authorised --> voided : CANCEL (customer) / cancelFree, sends ORDER_CANCELLED to fulfillment (rollback)
  capturing --> captured : CAPTURED(chargeId) (server) / recordCapture
  capturing --> voided : CAPTURE_FAILED(reason) (server) / decline, sends ORDER_CANCELLED to fulfillment (rollback)
  captured --> refunding : RETURNED from fulfillment / requestRefund
  refunding --> refunded : REFUNDED (server) / recordRefund
  refunded --> [*]
  voided --> [*]
```
<!-- /diagram -->

<!-- diagram:fulfillment -->
```mermaid
stateDiagram-v2
  direction LR
  state "unfulfilled" as unfulfilled
  state "packed" as packed
  packed : packedAt
  state "shipped" as shipped
  shipped : carrier, trackingNumber, shippedAt
  state "delivered" as delivered
  delivered : trackingNumber, deliveredAt
  state "returned" as returned
  returned : trackingNumber, returnedAt
  state "cancelled" as cancelled
  cancelled : cancelledAt
  [*] --> unfulfilled : PLACE (customer)
  unfulfilled --> packed : PACK (warehouse) [windowClosed] / pack
  unfulfilled --> cancelled : ORDER_CANCELLED from payment / cancel
  packed --> shipped : SHIP(carrier, trackingNumber) (warehouse) [paymentCaptured] / ship
  packed --> cancelled : ORDER_CANCELLED from payment / cancel
  shipped --> delivered : DELIVERED (warehouse) / deliver
  delivered --> returned : RETURN_RECEIVED (warehouse) / receiveReturn, sends RETURNED to payment (rollback)
  returned --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## 2. Subscription

**Verdict: fits with a provider-inbox pattern.** Trials, proration, dated dunning, grace, pause/resume and provider ordering all pass unchanged. Seven expanded `newer` checks and four `applied` calls remain. Direct internal sends also update the watermark. Duplicate/reused IDs, rejection policy and exception rollback remain the endpoint's responsibility.

Unknown spread fields still compile but fail runtime validation. A malformed timer step still fails once, stays pending, appears in the internal overdue view and succeeds after fixing/rearming. Plan and providerEventAt remain plain writable row fields. An older cancellation intention still succeeds after a same-kind provider renewal. History has no rules identity.

<!-- diagram:subscription -->
```mermaid
stateDiagram-v2
  direction LR
  state "trialing" as trialing
  state "active" as active
  active : periodStart, periodEnd
  state "past_due" as past_due
  past_due : invoiceId, failedAt, retries, nextRetryAt
  state "charging" as charging
  charging : invoiceId, failedAt, retries
  state "grace" as grace
  grace : invoiceId, endsAt
  state "paused" as paused
  paused : resumeAt
  state "canceled" as canceled
  canceled : canceledAt, reason
  [*] --> trialing : SUBSCRIBE (customer)
  trialing --> active : TRIAL_OVER after 14 days / startPeriod
  trialing --> trialing : CHANGE_PLAN(plan) (customer) [otherPlan] / switchPlan
  trialing --> canceled : CANCEL (customer) / cancelRequested
  active --> active : RENEWED(occurredAt, periodStart, periodEnd) (server) [newer] / renew
  active --> past_due : PAYMENT_FAILED(occurredAt, invoiceId) (server) [newer] / startDunning
  active --> active : CHANGE_PLAN(plan) (customer) [otherPlan] / prorate
  active --> paused : PAUSE(resumeAt) (customer) [futureDate] / pause
  active --> canceled : CANCEL (customer) / cancelRequested
  past_due --> charging : RETRY_DUE at nextRetryAt / retryCharge
  past_due --> active : RENEWED(occurredAt, periodStart, periodEnd) (server) [newer] / renew
  past_due --> canceled : CANCEL (customer) / cancelRequested
  charging --> past_due : PAYMENT_FAILED(occurredAt, invoiceId) (server) [1. newer, retriesLeft] / nextRetry
  charging --> grace : PAYMENT_FAILED(occurredAt, invoiceId) (server) [2. newer] / startGrace
  charging --> active : RENEWED(occurredAt, periodStart, periodEnd) (server) [newer] / renew
  charging --> canceled : CANCEL (customer) / cancelRequested
  grace --> canceled : GRACE_OVER at endsAt / cancelUnpaid
  grace --> active : RENEWED(occurredAt, periodStart, periodEnd) (server) [newer] / renew
  grace --> canceled : CANCEL (customer) / cancelRequested
  paused --> active : RESUME_DUE at resumeAt / resume
  paused --> active : RESUME (customer) / resume
  paused --> canceled : CANCEL (customer) / cancelRequested
  canceled --> [*]
```
<!-- /diagram -->

## 3. Approval

**Verdict: fits as is.** SUBMIT creates one approval per approver and the indexed join approves on the last decision. ROUND_CLOSED ignores decided approvers' refusals. The added receiver bug test fails the whole REJECT, undoing both the document change and an earlier successful close delivery; retry after the fix closes the round normally.

REASSIGN still moves pending.overdueAt, or explicitly enters pending from escalated, with a fresh 48 hours. The payloadless rejection still normalizes `from.id`, reads the sender's stored rejected state and copies the reason. This adds a read and couples the machines to that stored shape. Both wrong-table resolver probes still compile, then fail with LINK_TARGET and rollback. Plain approverId patches still bypass REASSIGN and its notification.

<!-- diagram:links:review -->
```mermaid
flowchart LR
  review["review<br/>documents.state"]
  approval["approval<br/>approvals.state"]
  review -->|"creates 1+ by REQUEST"| approval
  review -.->|"ROUND_CLOSED (ignore)"| approval
  approval -.->|"APPROVED (rollback)"| review
  approval -.->|"REJECTED (rollback)"| review
```
<!-- /diagram -->

<!-- diagram:review -->
```mermaid
stateDiagram-v2
  direction LR
  state "draft" as draft
  state "in_review" as in_review
  in_review : round, submittedAt
  state "approved" as approved
  approved : round, approvedAt
  state "rejected" as rejected
  rejected : round, rejectedBy, reason, rejectedAt
  [*] --> draft : CREATE (owner)
  draft --> in_review : SUBMIT(approvers) (owner) [hasApprovers] / submit, creates 1+ approval by REQUEST
  in_review --> approved : APPROVED from approval [1. allApproved] / approve
  in_review --> in_review : APPROVED from approval [else]
  in_review --> rejected : REJECTED from approval / reject, sends ROUND_CLOSED to approval (ignore)
  rejected --> in_review : SUBMIT(approvers) (owner) [hasApprovers] / submit, creates 1+ approval by REQUEST
  approved --> [*]
```
<!-- /diagram -->

<!-- diagram:approval -->
```mermaid
stateDiagram-v2
  direction LR
  state "pending" as pending
  pending : overdueAt
  state "escalated" as escalated
  escalated : escalatedAt
  state "approved" as approved
  approved : decidedAt
  state "rejected" as rejected
  rejected : reason, decidedAt
  state "cancelled" as cancelled
  cancelled : cancelledAt
  [*] --> pending : REQUEST from review / request
  pending --> approved : APPROVE (approver) / approve, sends APPROVED to review (rollback)
  pending --> rejected : REJECT(reason) (approver) / reject, sends REJECTED to review (rollback)
  pending --> pending : REASSIGN(approverId) (manager) [notOnRound] / reassign
  pending --> cancelled : ROUND_CLOSED from review / close
  pending --> escalated : OVERDUE at overdueAt / escalate
  escalated --> approved : APPROVE (approver) / approve, sends APPROVED to review (rollback)
  escalated --> rejected : REJECT(reason) (approver) / reject, sends REJECTED to review (rollback)
  escalated --> pending : REASSIGN(approverId) (manager) [notOnRound] / reassign
  escalated --> cancelled : ROUND_CLOSED from review / close
  approved --> [*]
  rejected --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## 4. Ticket

**Verdict: fits as is.** OPEN starts lifecycle and both SLA clocks. Pause/resume, solve, reopen and auto-close still pass. Finished/breached clocks still refuse later news under ignore without blocking lifecycle changes. A receiver bug now fails SOLVE atomically rather than concealing a running clock behind a solved ticket.

Purge behavior is unchanged: public purge is refused, unfinished siblings require internal force, and force cancels every sibling timer. A closed ticket with a met, structurally reopenable resolution clock still needs force. A row with all machines final purges normally. Plain priority patches still do not move clocks; no reprioritization event is implemented.

<!-- diagram:links:lifecycle -->
```mermaid
flowchart LR
  lifecycle["lifecycle<br/>tickets.lifecycleState"]
  firstResponse["firstResponse<br/>tickets.firstResponseState"]
  resolution["resolution<br/>tickets.resolutionState"]
  lifecycle -.->|"RESPONDED (ignore)"| firstResponse
  lifecycle -.->|"PAUSE (ignore)"| resolution
  lifecycle -.->|"SOLVED (ignore)"| resolution
  lifecycle -.->|"RESUME (ignore)"| resolution
  lifecycle -.->|"REOPENED (ignore)"| resolution
```
<!-- /diagram -->

<!-- diagram:lifecycle -->
```mermaid
stateDiagram-v2
  direction LR
  state "open" as open
  state "pending_customer" as pending_customer
  pending_customer : askedAt
  state "on_hold" as on_hold
  on_hold : reason
  state "solved" as solved
  solved : solvedAt
  state "closed" as closed
  closed : closedAt
  [*] --> open : OPEN (customer)
  open --> open : AGENT_REPLY (agent), sends RESPONDED to firstResponse (ignore)
  open --> pending_customer : ASK_CUSTOMER (agent) / ask, sends RESPONDED to firstResponse (ignore), sends PAUSE to resolution (ignore)
  open --> on_hold : HOLD(reason) (agent) / hold
  open --> solved : SOLVE (agent) / solve, sends RESPONDED to firstResponse (ignore), sends SOLVED to resolution (ignore)
  open --> open : CUSTOMER_REPLY (customer)
  pending_customer --> open : CUSTOMER_REPLY (customer), sends RESUME to resolution (ignore)
  pending_customer --> solved : SOLVE (agent) / solve, sends RESPONDED to firstResponse (ignore), sends SOLVED to resolution (ignore)
  on_hold --> open : RELEASE (agent)
  on_hold --> solved : SOLVE (agent) / solve, sends RESPONDED to firstResponse (ignore), sends SOLVED to resolution (ignore)
  on_hold --> on_hold : CUSTOMER_REPLY (customer)
  solved --> closed : AUTO_CLOSE after 7 days / close
  solved --> open : CUSTOMER_REPLY (customer), sends REOPENED to resolution (ignore)
  closed --> [*]
```
<!-- /diagram -->

<!-- diagram:firstResponse -->
```mermaid
stateDiagram-v2
  direction LR
  state "due" as due
  due : dueAt
  state "met" as met
  met : respondedAt
  state "breached" as breached
  breached : breachedAt
  [*] --> due : OPEN (customer) / startClock
  due --> met : RESPONDED from lifecycle / meet
  due --> breached : MISSED at dueAt / breach
  met --> [*]
  breached --> [*]
```
<!-- /diagram -->

<!-- diagram:resolution -->
```mermaid
stateDiagram-v2
  direction LR
  state "running" as running
  running : dueAt
  state "paused" as paused
  paused : remainingMs
  state "breached" as breached
  breached : breachedAt
  state "met" as met
  met : remainingMs
  [*] --> running : OPEN (customer) / startClock
  running --> paused : PAUSE from lifecycle / pause
  running --> met : SOLVED from lifecycle / meet
  running --> breached : MISSED at dueAt / breach
  paused --> running : RESUME from lifecycle / resume
  paused --> met : SOLVED from lifecycle / meet
  met --> running : REOPENED from lifecycle / resume
  breached --> [*]
```
<!-- /diagram -->

## 5. Jobs

**Verdict: fits as is.** Claim limits, worker tokens, heartbeat deadlines, late reports, four-attempt backoff, quiet-worker timeouts and user cancellation all pass unchanged. There are no machine links. Step history stays disabled while diagnostics remain available.

Five heartbeats still cancel five scheduled jobs. The at deadline is correct, but there is no scheduling-churn optimization. Server START still cannot be inspected even internally; an attempted send explains the running limit.

<!-- diagram:job -->
```mermaid
stateDiagram-v2
  direction LR
  state "queued" as queued
  queued : attempt
  state "running" as running
  running : attempt, workerId, startedAt, deadline
  state "retrying" as retrying
  retrying : attempt, lastError, retryAt
  state "succeeded" as succeeded
  succeeded : attempt, output, finishedAt
  state "failed" as failed
  failed : attempts, error, failedAt
  state "cancelled" as cancelled
  cancelled : cancelledAt
  [*] --> queued : ENQUEUE (owner) / enqueue
  queued --> running : START(workerId) (server) [underLimit] / claim
  queued --> cancelled : CANCEL (owner) / cancel
  running --> running : HEARTBEAT(attempt) (server) [currentRun] / beat
  running --> succeeded : SUCCEEDED(attempt, output) (server) [currentRun] / succeed
  running --> retrying : FAILED(attempt, error) (server) [1. currentRun, retriesLeft] / backOff
  running --> failed : FAILED(attempt, error) (server) [2. currentRun] / giveUp
  running --> retrying : STALLED at deadline [1. retriesLeft] / backOff
  running --> failed : STALLED at deadline [else] / giveUp
  running --> cancelled : CANCEL (owner) / cancel
  retrying --> queued : RETRY_DUE at retryAt / requeue
  retrying --> cancelled : CANCEL (owner) / cancel
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## Re-testing v6's thirteen ranked gaps

All retained regression/type probes ran against v7. “Remains” means the cost is still present, not that the lifecycle is unexpressible. The row numbers match v6's ranking.

| v6 gap | v7 result and evidence |
| --- | --- |
| 1. Unexpected ignored failures | **Error policy fixed.** The two flipped tests and new approval test require atomic failure. Receiver LINK_DEPTH/LINK_BUDGET propagate too. Expected refusal diagnostics still require history; successful send has no per-link summary. |
| 2. Typed receiver/sender IDs | **Remains.** Approval's two wrong-table resolver probes compile and fail with LINK_TARGET at runtime. `from.id` remains string and needs normalization. Required onRefused is fixed at the type boundary, but it does not type the target table. |
| 3. Exhaustive shared rules | **Remains.** The manifest coverage test still pins explicit state sets across all five scenarios. A new state can miss a fragment unless that test is updated. |
| 4. Provider inbox policy | **Remains.** Two uses, 20 physical LOC; duplicate/reuse/cross-target, ordering, refused-delivery and exception rollback checks pass. Duplicate returns `duplicate`, not the original result. Pruning history leaves the inbox intact. |
| 5. Protected common fields | **Remains in these schemas.** Plan and approverId bypass tests pass; providerEventAt remains writable too. Repeating protected data in every state union member remains a supported local answer, with duplication/migration cost. |
| 6. Movable-deadline churn | **Remains.** Five job heartbeats cancel five jobs. Approval reassignment replaces its timer. Correctness passes; backend scheduling cost was not measured here. |
| 7. Stale-intention protection | **Remains.** The same-kind subscription plan changes and cancellation after provider renewal still succeed. Convex serializes writes but does not infer a stale human intention. |
| 8. Server-event inspection | **Remains.** Internal job START is absent from inspect; supplying it is a type error. Sending it still explains the running limit. |
| 9. Watermark bookkeeping | **Remains.** Seven newer/four applied sites still live in subscription. Direct-send and ordering tests pass; future transitions can still forget the convention. |
| 10. Rules identity on history | **Remains.** The subscription audit test still finds no version/revision identity on its step. |
| 11. Exact return/deep readonly types | **Remains.** Unknown spread fields compile and fail validation; known cross-state fields fail statically too. A nested order-line mutation still compiles but deep runtime freezing throws and preserves stock. |
| 12. Unattended recovery/migration | **Remains, more visible.** The new order fault leaves expiry failed until explicit rearm. The retained subscription timer recovery passes too. No automatic bounded retry or renamed-event migration policy was added. |
| 13. Human wording | **Remains caller-owned.** Raw names appear in diagrams/refusals. Branch-specific copy needs a UI mapping; no page exists here and no invented UI LOC is counted. |

## Re-testing v6's costs

| Cost carried from v6 | v7 result |
| --- | --- |
| Sub-transactions per ignore delivery | **Remains.** One for expiry, up to two for ticket events, and one per fan-out target for approval. Refusals still need isolation to undo a downstream refused rollback. No new latency or contention claim is made. |
| Builder/brand setup | **Improved.** Five shared app lines removed; only catalog builders add the brand. All operator brand requirements now fail at compile time as well as runtime. Tests use the async helper seam, not machines.internal. |
| Caught failures and start restrictions | **Unchanged.** Caught post-write errors and caught failed child births still fail the mutation; caught pre-write NOT_FOUND can commit. Starts still cannot send/create, with no lifecycle cost here. |
| Purge finality | **Unchanged.** Closed lifecycle plus reopenable met clock needs force; all three ticket purge cases pass. |
| Thin results | **Improved correctness, diagnostics still thin.** A broken ignored receiver now throws; the result no longer disguises that bug. `to` reports the row after links, verified by the new link-back fixture. Expected refusals still live only in history. |
| Re-entry deletion | **Unchanged.** Approval retains pending.overdueAt, two deadline constructions and a separate escalated REASSIGN target. No follow-up endpoint is required. |
| Link payload deletion | **Unchanged.** Approval still needs normalization, one sender-row read and a state-kind assertion. Its reason was already persisted, so no new reason field is needed. |
| Label deletion | **Unchanged.** Friendly and context-sensitive copy belongs to pages. No replacement map is counted in these UI-free scenarios. |
| expectedState deletion | **Unchanged.** No production endpoint used it. Same-kind stale intentions still require an event/guard precondition if the app wants to reject them. |
| Inspect without trial input | **Unchanged.** Required payload means needs_input, even for a guard that could answer from row data. A draft SHIP payload recovers the explanation. Unauthorized inspect remains null. |
| Fault-injection maintenance | **Remains test-only.** test.code.ts captures callbacks under Vitest and runs the actual library. No library patch or production implementation export was added. |

## Still missing, ranked

The v6 blocker is fixed. I rank the remaining gaps by practical correctness/operational exposure, then maintenance and convenience. None blocks the five implemented flows.

1. **Unattended timer recovery and migration.** Order now demonstrates that a receiver bug leaves money/stock-related expiry pending. The manual overdue/fix/rearm path works. A documented bounded retry, alerting and renamed-timer reconciliation policy would matter more than another builder abstraction. This is a deliberate one-delivery limit, not a newly broken timer.
2. **Typed receiver and sender IDs.** Wrong-table links still compile. Keep runtime checks; catalog-aware target types and narrowed sender IDs would prevent the mistake earlier.
3. **Exhaustive shared-rule applicability.** Fragments plus coverage tests work, but omission on a newly added state remains easy. Explicit coverage/overlap checking would remove that convention.
4. **Provider inbox policy.** Keep the small scoped helper today. A reusable optional inbox would need target/payload reuse checks, refused-delivery policy, retention and replay semantics independent of history.
5. **Convenient protection of common owned data.** Move plan/approverId into every state member if protection is required now. Avoiding that duplication would need an explicit owned-field mechanism; the library already offers a correct local representation.
6. **Optional stale-intention protection.** Put a revision/value in event data and check it in a guard. There is no generic precondition for same-kind edits.
7. **Movable-deadline scheduling churn.** Correct at timers remain chatty. Retaining a later wakeup and checking early could save work, but backend cost needs measuring before a redesign.
8. **Server-event inspection.** Internal operators still need a send to learn START's guard explanation.
9. **Event-wide watermark conventions.** Subscription still repeats seven guard/four update sites. A shared event policy could prevent future omissions.
10. **Rules identity in history.** Retain deployed manifests separately today. Optional manifest/version identity would make audits and migrations less ambiguous.
11. **Exact effect return and deep readonly types.** Explicit state construction plus runtime validation/freezing is safe. Unknown spreads and nested writes still escape static checks.
12. **Expected-refusal diagnostics on results.** Error propagation fixes the dangerous case. Ordinary ignored refusals still need a history read; an optional per-link summary would improve operator/caller visibility.
13. **Shared human wording.** Pages can own this now. Description metadata across all generated surfaces is convenience, not a blocked lifecycle.

## New problems and limits in v7

- **Bug handling now blocks the sender.** The reproduced SOLVE, expiry and rejection failures are the intentional tradeoff described above. A caller that wanted the main step to stand through arbitrary receiver bugs would need a separately designed durable process. I did not add one to preserve an unsafe test expectation.
- **A failed expiry needs intervention.** After fixing code, the scheduler does not automatically retry. Reserved stock remains reserved until rearm. Existing overdue diagnostics expose it, but somebody must operate them.
- **The shallower depth limit can reject future chains.** LINK_DEPTH is now 4. Current linked scenarios reach at most two hops: approval → review → other approvals; order/ticket use one. None is near four. This port does not remeasure Convex's nesting cap. Extra nesting around a step can still hit Convex's cap first, and v7 correctly fails rather than hides that error.
- **Builder and internal-reference changes break old wiring.** This port had to update three catalogs, app re-exports and fixture references. It is migration/test work, with five fewer production lines afterward. The async helper must be awaited.
- **No new normal-flow regression reproduced.** All existing lifecycle, refusal, timer, role, provider and purge tests pass. The remaining v6 gaps above were not silently fixed by this small pass.

## Schema changes and migration boundary

**No app schema change from v6 to v7.** No state data, plan, approver, watermark or library table was changed here. The v6 addition of required approvals.state.pending.overdueAt remains; a backend upgrading from v5 would still need that older migration and its old timer-delivery reference migration. The isolated schemas are test fixtures only, and generated files are unchanged. No migration or backend deployment was performed.

## Checks and limits

From `scenarios-a/`, I ran these exact check/generation commands:

```bash
npm run typecheck
npm test
npm run lint
npx prettier --write --print-width 150 convex/machines.ts convex/functions.ts convex/test.setup.ts convex/isolationProbe.fixture.ts convex/timerProbe.fixture.ts convex/v5.test.ts convex/v6.test.ts convex/v7.types.check.ts convex/approval/approval.test.ts scripts/measure.ts
npm run measure -- --write
npm run diagrams
npm run check
```

The initial typecheck failed on v6's removed builders and public fixture delivery references. During implementation, compile probes also caught a helper type mismatch and an over-broad malformed-definition inference; those are corrected. The final check passes both TypeScript projects, **94 tests in 9 files**, v7 lint rules, **nine state diagrams and three linked diagrams**, and the v6/v7 measurement snapshot. Every ts-expect-error must be a real error, while intentionally compiling probes pin the remaining holes.

Diagrams above and in [docs/diagrams.md](docs/diagrams.md) come from the unchanged library mermaid renderer. Diagram source freshness is checked; no Mermaid images were rendered. Tests use convex-test, fake time, actual scenario definitions and delivery handlers. No backend was started, so this is not a new backend nesting, latency, throughput, contention, provider-integration or production-migration measurement. The root README's backend evidence remains separate from this port's tests.
