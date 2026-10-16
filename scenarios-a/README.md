# Scenarios A on v6

I ported all five scenarios against the unchanged v6 library. The 76 existing tests still pass after updating assertions for the intentional contracts, and 14 additional tests cover v6's changes. The full check passes **90 tests in 9 files**, both TypeScript projects, lint, all generated diagrams and the pinned measurement snapshot.

**v6 makes this app smaller, but does not remove an outside workaround.** App code falls **1,394 → 1,325 code lines, 5.0%**. Normalized code falls **1,391 → 1,322, 5.0%**. Machine source loses 90 lines, direct endpoint result validators add 19, and branded delivery wiring adds two. Most of the saving is deleting presentation labels. This is source size, not a speed measurement.

The verdicts stay the same: **order and subscription fit with a provider-inbox pattern; approval, ticket and jobs fit as is.** Approval needs its `overdueAt` field back. Its rejection reason already lived in the sender's state, so the receiver now reads it there. Nothing becomes unexpressible.

There is a real operational tradeoff: **`ignore` also swallows programming errors in the receiver.** The ticket probe makes SOLVE return `done` while the SLA update throws, rolls back and later breaches. The error is recorded in history, but nothing in the returned result tells the caller. I would want to see that bug.

```bash
cd scenarios-a
npm run check
npm run diagrams
npm run measure
npm run measure -- --write
```

All edits are inside `scenarios-a/`, left uncommitted. No library edit, deployment, codegen, backend or provider call was needed.

## Measurements

The baseline is **`5bba9a04aa52ac1ae22e08bf2d044b93a44b31d9`**, HEAD before this port. `scripts/measure.ts` was re-pinned before the scenario edits. It recounts that commit's v5 scenario files with path-scoped `git show`, against the current v6 files. It does not execute the incompatible v5 sources. The committed v5 snapshot supplies v4 and earlier measurements: v4 source at `8442a6436391127fb9464b791d15c261ef653053`, v3 at `eb21b2059a7188e169649d53140c5ec72e6bb39b`, and v2's recorded baseline. Those older versions were not re-run.

A code line has code after comments and blanks are removed. Machine files include each scenario's `states.ts` and machine modules; endpoint/helper files include providers, stock and endpoints. Shared infrastructure is counted once. Tests, probes, fixtures, generated code, scripts, diagrams and the library are excluded. File sets and the comment-removal algorithm are unchanged from v5. Normalization strips comments, then uses Prettier 3.9.10 at 150 columns. No declarations are subtracted.

| Scenario | Total LOC, v2 → v3 → v4 → v5 → v6 | Outside workaround incidences, v2 → v3 → v4 → v5 → v6 | v5 → v6 verdict |
| --- | --- | --- | --- |
| Order | 341 → 311 → 316 → 334 → 309 | 3 → 1 → 1 → 1 → 1 | Pattern → pattern |
| Subscription | 331 → 297 → 248 → 261 → 245 | 4 → 1 → 1 → 1 → 1 | Pattern → pattern |
| Approval | 301 → 251 → 236 → 241 → 235 | 2 → 0 → 0 → 0 → 0 | As is → as is |
| Ticket | 257 → 232 → 203 → 215 → 199 | 3 → 1 → 0 → 0 → 0 | As is → as is |
| Jobs | 236 → 197 → 196 → 207 → 199 | 4 → 0 → 0 → 0 → 0 | As is → as is |
| Five scenarios | 1,466 → 1,288 → 1,199 → 1,258 → 1,187 | 16 → 3 → 2 → 2 → 2 | |
| Shared infrastructure | 194 → 93 → 133 → 136 → 138 | | |
| **All app code** | **1,660 → 1,381 → 1,332 → 1,394 → 1,325** | **16 → 3 → 2 → 2 → 2** | |

“Pattern” means fits with a pattern. “As is” means the library's starts, effects, guards, links, joins and timers express the implemented flow without outside orchestration. Two machines on a row, indexed joins and an `at` deadline are supported shapes. These verdicts do not claim ordinary app fields are protected or unexpected ignored errors are harmless. The v2 subscription, approval and jobs verdicts had caveats about dated timers, fan-out and growing backoff. The corrected v3 shared count remains 93, not the old README's inaccurate 102.

| Scenario | Normalized machine LOC, v5 → v6 | Normalized endpoint/helper LOC, v5 → v6 | Normalized total LOC, v5 → v6 |
| --- | ---: | ---: | ---: |
| Order | 242 → 214 | 92 → 95 | 334 → 309 |
| Subscription | 212 → 193 | 49 → 52 | 261 → 245 |
| Approval | 187 → 176 | 51 → 56 | 238 → 232 |
| Ticket | 189 → 170 | 26 → 29 | 215 → 199 |
| Jobs | 150 → 137 | 57 → 62 | 207 → 199 |
| Shared | | | 136 → 138 |
| **All app code** | **980 → 890** | **275 → 294** | **1,391 → 1,322** |

The 19 added endpoint lines are `returns: machine.results.*` on endpoints that directly return a machine result. They are included, even though v6 does not require adopting them. There was no production lookup for created child IDs to remove in v5. Approval's test setup now uses `submitted.created.approvals` instead of an ID-discovery query; that saves test work, not counted app code. Reads that find the current approver's decision remain necessary.

| Outside orchestration | Incidences, v5 → v6 | Physical code LOC, v5 → v6 |
| --- | ---: | ---: |
| Order provider inbox use | 1 → 1 | 1 → 1 |
| Subscription provider inbox use | 1 → 1 | 3 → 3 |
| Approval, ticket, jobs | 0 → 0 | 0 → 0 |
| Shared inbox helper | | 15 → 15 |
| Shared providerEvents declaration | | 1 → 1 |
| **Total** | **2 → 2** | **20 → 20** |

The script measures the endpoint conditional spans and the helper once physically. Ordinary roles, pricing, stock, proration, joins and fragments are business logic. Approval's restored deadline is inside its machine, so it costs schema data and machine code but no outside incidence. No new reconciliation service or retry loop has been hidden from these counts.

## 1. Order

| Version | Machine LOC | Endpoint/helper LOC | Total LOC | Outside workarounds | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| v2 | 235 | 106 | 341 | 3 | Pattern |
| v3 | 209 | 102 | 311 | 1 | Pattern |
| v4 | 222 | 94 | 316 | 1 | Pattern |
| v5 | 242 | 92 | 334 | 1 | Pattern |
| v6 | 214 | 95 | 309 | 1 | Pattern |

**Verdict: fits with a pattern.** Payment and fulfillment still share one row and PLACE starts both. Reserving and releasing stock remain transactional. Provider actions and the scoped event-ID inbox remain at the boundary. CANCEL, CAPTURE_FAILED and RETURNED use rollback; NEVER_PAID uses ignore.

The old divergent-row test still proves manual cancellation rolls back if fulfillment refuses, while expiry restocks and records the mismatch. A new receiver-throw probe goes further: fulfillment writes a notification, schedules a job, then throws. Its notification, job and step disappear; payment's expiry, restock and ignored-history fact commit. A rollback delivery of the same kind of bug still propagates and undoes both machines.

SHIP is a real inspection regression: without its required tracking payload, v6 returns `needs_input` and no payment explanation. Supplying a draft SHIP event recovers the same guard answer. No production endpoint previously supplied a snapshot precondition.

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

| Version | Machine LOC | Endpoint/helper LOC | Total LOC | Outside workarounds | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| v2 | 236 | 95 | 331 | 4 | Pattern |
| v3 | 217 | 80 | 297 | 1 | Pattern |
| v4 | 199 | 49 | 248 | 1 | Pattern |
| v5 | 212 | 49 | 261 | 1 | Pattern |
| v6 | 193 | 52 | 245 | 1 | Pattern |

**Verdict: fits with a pattern.** Trials, proration, dated dunning, grace, pause and resume still work with the same inbox and provider watermark. Seven expanded transitions check `newer`; four effects call `applied`. Direct branded sends still update the watermark, so bypassing the endpoint does not bypass ordering.

The partial-state, cross-state spread and unknown-field probes still fail safely at runtime. The known cross-state spread fails at compile time; the unknown extra field through a spread still compiles. One malformed timer delivery fails once, stays pending, appears in the internal overdue mutation and succeeds after the effect is fixed and the timer rearmed. `inspect` now gives only the timer deadline, with job failures available through `overdueTimers`.

Plan and providerEventAt remain plain writable fields. The guarded db can still skip proration or poison the watermark. Two successive same-kind plan changes still apply. The old expectedState plan test already demonstrated a hole in v5 because plan was outside state; v6 removes the precondition entirely. History still has no rules identity.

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

| Version | Machine LOC | Endpoint/helper LOC | Total LOC | Outside workarounds | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| v2 | 231 | 70 | 301 | 2 | Pattern |
| v3 | 195 | 56 | 251 | 0 | As is |
| v4 | 185 | 51 | 236 | 0 | As is |
| v5 | 190 | 51 | 241 | 0 | As is |
| v6 | 179 | 56 | 235 | 0 | As is |

**Verdict: fits as is, with a small deletion cost.** SUBMIT still creates one approval per approver and the indexed join approves only on the last decision. Each decision tells the review with rollback. ROUND_CLOSED fan-out uses ignore for already-decided approvals.

REASSIGN from pending stays pending and moves `overdueAt`; REASSIGN from escalated explicitly enters pending. Both get a fresh 48 hours. The original deadline-crossing test passes and an added test covers reassignment after escalation. This restores one required state field and two deadline expressions that v5's re-entry removed. It does not restore a follow-up endpoint.

REJECTED is payloadless. `reason` already lived in approval's rejected state in v5, so there is no reason-field schema addition. The review normalizes `from.id`, reads the sender and checks it is rejected, then copies its approverId and reason. This adds a sender-row read and couples the receiver to that stored shape. Fan-out excludes the rejecting approver using the review's saved rejection data. Its resolver runs once for the ID list, and the receiver sees the already-written review through `from`.

Missing link payload fields are no longer a possible link-construction error. An invalid sender state is rejected before delivery. Wrong-table IDs still compile; both the rollback decision target and the ignore fan-out target throw LINK_TARGET and roll the decision back. `ignore` isolates receiver failures, not a broken sender resolver or invalid target. A plain approverId patch still bypasses REASSIGN and its notification.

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

| Version | Machine LOC | Endpoint/helper LOC | Total LOC | Outside workarounds | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| v2 | 198 | 59 | 257 | 3 | Pattern, strained |
| v3 | 180 | 52 | 232 | 1 | Pattern |
| v4 | 177 | 26 | 203 | 0 | As is |
| v5 | 189 | 26 | 215 | 0 | As is |
| v6 | 170 | 29 | 199 | 0 | As is |

**Verdict: fits as is.** OPEN starts lifecycle and both SLA clocks. Pausing/resuming resolution, solving, reopening and cancelling auto-close still work. Lifecycle-to-clock links remain ignore because a finished clock may normally refuse later news.

The new cost is visible when refusal is actually a bug. The injected resolution `meet` throws after a write. SOLVE returns done, firstResponse becomes met, resolution remains running with its original timer, and later breaches while lifecycle is solved. Its failed write rolls back and ignored history records the error. This is intentional v6 delivery behavior, but a successful caller result can conceal an inconsistent business outcome. I would want an error policy distinct from an expected refusal, or a visible diagnostic result and alerting.

Purge behavior is unchanged. Public purge is refused; unfinished siblings require internal force. Force cancels every sibling timer and records three purges. A closed ticket with a met resolution still needs force because that machine structurally accepts REOPENED, even though the closed lifecycle cannot send it. A row with all machines final purges normally. Plain priority patches still do not move the clocks; this scenario has no reprioritization event.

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

| Version | Machine LOC | Endpoint/helper LOC | Total LOC | Outside workarounds | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| v2 | 163 | 73 | 236 | 4 | Pattern |
| v3 | 137 | 60 | 197 | 0 | As is |
| v4 | 139 | 57 | 196 | 0 | As is |
| v5 | 150 | 57 | 207 | 0 | As is |
| v6 | 137 | 62 | 199 | 0 | As is |

**Verdict: fits as is.** The queue still skips users at their three-running-job limit, retries with growing backoff, refuses reports from old attempts, and lets the owner cancel. Heartbeats stay in running and move an `at` deadline, so deleting re-entry costs this scenario nothing. Job step history remains disabled; purge diagnostics remain recorded.

The cost probe still counts five cancelled scheduled jobs for five heartbeats. No timer churn improvement was found. Internal START remains absent from inspection, even with the internal brand and a draft payload; operators must attempt a send to get its guard reason.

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

## Re-testing v5's eleven ranked gaps

Each row corresponds to the same numbered item in the v5 README. “Remains” means the port or a retained regression still exhibits the cost, not that the library cannot express the lifecycle.

| v5 gap | v6 result and evidence |
| --- | --- |
| 1. Exhaustive shared-rule applicability | **Remains.** `as const` fragments work and `links.test.ts` checks the intended state sets in all five scenarios. A newly added state can still be omitted unless that test is updated. No library coverage declaration appeared. |
| 2. State-specific event explanations | **Removed from library responsibility, not recovered.** Labels and branch copy are gone. Four scenarios still have meanings that differ by branch. Diagrams retain numbered guard alternatives; pages must map stable names and context to words. There is no page in this suite, so no invented UI code is counted. |
| 3. Typed link contracts | **Payload half removed; receiver-ID half remains.** Machine payload definitions are rejected. Approval reads validated sender state instead. Both wrong-table resolvers still compile and fail as LINK_TARGET at runtime. `from.id` is still string, requiring normalization. See approval type probes, bad-target tests and v6 definition probe. |
| 4. Protected common fields | **Still exposed in these schemas.** Plan and approverId bypass tests still pass; providerEventAt is writable too. v6 documents the supported answer: repeat protected data in every union member. That could protect them today, at a schema/duplication cost. This port preserves v5's representation for the comparison. |
| 5. Provider inbox policy | **Remains: two incidences, 20 physical LOC.** Duplicate/reuse/cross-order, ordering, rejected-delivery and exception rollback tests pass. Duplicate returns `duplicate`, not the original result. Pruning history leaves the inbox intact. |
| 6. Movable-deadline churn | **Remains.** Five job heartbeats cancel five jobs. Approval replaces its timer by moving its restored deadline field. Correctness passes; no backend cost or latency claim is made. |
| 7. Server-event inspection | **Remains.** Job START is not inspectable even for internal callers; its send explains the running limit. The compile-time probe still rejects a server event supplied to inspect. |
| 8. Event-wide watermark policy | **Remains.** Seven expanded `newer` checks and four `applied` calls still live in subscription. Direct-send, ordering and dunning tests pass; future transitions can still forget bookkeeping. |
| 9. Rules identity in history | **Remains.** The subscription old-row probe finds no version/revision identity on a recorded step. |
| 10. Unknown effect fields through spreads | **Remains.** Unknown spread compiles and fails runtime validation; known cross-state fields fail both. See subscription types and both malformed-return tests. |
| 11. Unattended timer recovery/migration | **Remains.** One injected timer fails once. Internal overdue inspection, fixing and rearming work. No bounded automatic retry, renamed-event migration or reconciliation policy was added. All five scenarios use timers. |

The older ten-gap review's already-fixed boundaries also remain covered: row inspection hides all five birth events; starts have separate validators; server sends and births require the brand; internal births still run customer roles; job step history can be off; diagnostics and bounded pruning remain. The operator functions now need that brand too, including overdueTimers, which is a mutation. Periodic after timers still repeat and refused timers stay spent. Staying in a state does not rearm a refused after timer.

## Re-testing v5's seven new costs

| v5 cost | v6 result |
| --- | --- |
| Brand setup and test cost | **Remains, with two shared code lines added.** Existing worker/provider endpoints need no new production workflow. Delivery and operators now use a branded builder too. Unbranded operator calls fail at runtime. The test-only callback capture replaces the deleted implementation export, without a production escape hatch. |
| Order expiry policy and the timer-chain restriction | **Expiry tradeoff remains; chain restriction is fixed.** Timer links locally require ignore. The isolated source → receiver → rollback probe now loads and runs: a failed downstream agreement rolls back the receiver alone, while the source and its history commit. The catalog no longer rejects the entire chain. |
| Caught errors abort the entire mutation | **Narrowed as intended.** A caught failure after restocking still rolls everything back. Catching NOT_FOUND before the step writes now commits the handler's notification. Catching a failed child birth still cannot commit a half-created approval round. |
| Purge finality differs from business closure | **Remains.** The three ticket purge cases still pass. A closed ticket with a reopenable met clock needs force, even if the business considers it finished. |
| Labels lose branch copy and add map lines | **Maps deleted, source cost reduced; presentation capability removed.** Raw names now appear in refusals and diagrams. Pages own branch wording. No added page implementation is claimed. |
| Thin results move diagnostics into reads | **Partly fixed.** `created` is back, by table, and approval obtains child IDs directly. Link delivery results are still absent: both a clean SOLVE and a SOLVE with a broken ignored receiver return done/created. Callers still need history for delivery diagnostics. |
| Start sends/creates are prohibited | **Unchanged, no scenario cost.** All five births fit. Approval creates on SUBMIT, not CREATE. Definition tests still reject both operations at start. |

## What the deletions cost

| Deletion | Observed cost in these five scenarios |
| --- | --- |
| Re-entry | Approval needs `pending.overdueAt`, two deadline constructions and a different pending/escalated REASSIGN target. The native timer still preserves behavior. Jobs already moved an at field. Order, subscription and ticket did not use explicit re-entry. |
| Link payloads | Approval adds normalization, one sender-row read, a state-kind assertion and stored-shape coupling. Its reason was already persisted, so no new reason field is needed. All other machine links were already payloadless. The malformed-payload hole disappears by removing that API. |
| Labels | All five lose friendly state/event text in machine-generated surfaces. Four still need branch-specific wording if a page is built. All maps are deleted and no replacement UI map is counted because these scenarios have no UI. Source savings are real; presentation work has moved to the caller. |
| expectedState | **No production endpoint used it**, so no implemented business flow or outside-workaround count changes. The old plan probe already escaped it in v5. The optional protection against same-kind state-data changes is genuinely gone: the added stale subscription-intention probe shows CANCEL succeeding after a provider renewal changed its observed active period. Convex serializes writes; it does not know that an older user intention should be refused. |

The inspect Proxy deletion has a separate cost: required payload fields now always mean needs_input, even when a guard only reads the row. SHIP demonstrates this. Supplying a draft event restores the guard explanation. The benefit is a deterministic rule based on the validator.

## Still missing, ranked

This ranking puts reproduced operational and correctness exposure before presentation convenience. The local answers are small patterns or retained probes, not uncounted services built during this port.

1. **Unexpected ignored failures need a different policy or a visible result.** Order and ticket reproduce divergence after a receiver bug; approval's fan-out has the same exposure. Local answer: read/alert on ignored history and reconcile intentionally. Library change: separate expected refusal from thrown-error policy, for example ignore refusal but propagate unexpected errors, plus structured delivery diagnostics on the result or a queryable diagnostic kind/severity. Retrying blindly would not repair a programming bug.
2. **Typed receiver IDs and sender IDs, three linked scenarios.** Approval reproduces both wrong-table resolver holes. Local answer: normalization, runtime checks and rollback tests. Library change: catalog-aware resolver types tied to the receiver table, and sender table IDs narrowed by `from.machine`. Payload typing is no longer a missing feature.
3. **Exhaustive shared-rule applicability, five scenarios.** Local answer: explicit fragments and the existing manifest coverage test. Library change: a typed fragment with explicit state coverage and overlap checks, expanded before execution and diagrams. No implicit group arrows are needed.
4. **Provider inbox policy, two scenarios.** Local answer: the unchanged 20-LOC scoped helper/boundary. Library change: optional inbox table/helper with target/payload reuse checks, rejected-delivery policy, retention and result replay, independent of history.
5. **Convenient protection for common owned data, two reproduced bypasses.** Local answer available now: put plan/approverId in every union member. Library change only if avoiding that repetition is required: declared owned fields, guarded alongside state. v6 does not need a new mechanism merely to protect these values.
6. **Movable-deadline scheduling churn, two scenarios.** Local answer: correct at timers as implemented. Library change: keep an existing wakeup when a deadline moves later and recheck when it wakes early; moving earlier must schedule promptly. Actual backend cost still needs measurement.
7. **Optional stale-intention protection, one explicit new subscription probe.** Local answer: carry an expected revision/value in the event and check a guard before effects. Library change if this should be generic: a reusable revision or snapshot precondition covering the relevant state/owned fields. Different-kind refusal alone does not cover same-kind edits.
8. **Server-event inspection, jobs.** Local answer: a refused internal send gives the reason. Library change: branded internal inspection with server events and trial payloads through the same decision path.
9. **Event-wide watermark bookkeeping, subscription.** Local answer: seven newer/four applied sites. Library change: declared event/group guard and post-success hook shared with inspection.
10. **Rules identity on history, subscription's explicit audit probe.** Local answer: retain deployed manifests separately. Library change: optional rules version or manifest digest on history facts.
11. **Exact effect returns through unknown spreads, subscription.** Local answer: explicit state construction plus runtime validation. Library change: an exact-return helper or callback inference preserving unknown keys without worse errors. Also, v6's Readonly types are shallow: a nested order-line mutation still compiles, although deep runtime freezing correctly stops it. A deep readonly input type would catch that earlier.
12. **Unattended timer recovery and deployment migration, all timer-using scenarios.** Local answer: overdue view and manual repair/rearm. Library change if unattended handling is needed: explicit bounded retry and a documented migration/reconciliation API for removed/renamed timers. One-delivery remains intentional.
13. **Human wording across inspector, history and diagrams.** Local answer: page-owned mapping and context-sensitive copy, as v6 recommends. No library change is necessary for a page. If one shared explanation must serve all generated surfaces, the library would need optional transition-description metadata again. This is presentation convenience, not blocked lifecycle behavior.

## New problems and limits in v6

- **A successful result can hide a receiver bug.** SOLVE's broken SLA handler commits no partial receiver writes, which is good, but leaves a solved ticket with a running and eventually breached SLA. Payment expiry likewise succeeds with uncancelled fulfillment. The caller receives no ignored-delivery summary. These are injected faults in real scenario handlers, not claims that normal flows fail. History exposes them only if someone reads it.
- **A sub-transaction is now part of every ignore delivery.** Order expiry sends one, ticket operations can send two, approval closes one per target up to its 20-approver limit. This suite verifies identity/visibility/rollback through convex-test, not backend latency, nested-call limits or contention. The root README reports backend measurements; they are not new measurements from this port. A same-row link resolver remains cheap source code but now crosses a delivery mutation boundary.
- **Payload deletion adds a database dependency.** Approval's receiver must understand the sender's stored rejected state and normalize its untyped sender ID. The sender state is validated before delivery, so malformed data is caught earlier, but receiver and sender schema now need coordinated changes. No additional persisted rejection data was necessary here.
- **Re-entry deletion restores stored deadline bookkeeping.** Approval now has a schema migration to plan, and pending versus escalated needs a different target declaration. The deadline is correct and no outside endpoint is needed.
- **Inspection gives less pre-input feedback.** SHIP returns needs_input instead of explaining uncaptured payment until a draft payload is supplied. Unauthorized inspection is now null, and scheduled job failures moved to an internal mutation. Both are deliberate API changes, with caller/UI consequences.
- **No generic stale precondition remains.** No production caller here depended on it, but callers that want to refuse stale same-kind intentions must implement that contract in event data/guards. State-kind acceptance is insufficient.
- **Fault injection needed a new test seam.** `implementation` is deliberately gone. `test.code.ts` captures definition callbacks only under Vitest and still calls the actual library. It does not patch the library or expose internals to app code. This is test maintenance excluded from app LOC. Static Readonly is shallow even though runtime freezing is deep, as the type/runtime probes show.

## Schema changes and migration boundary

The only app-authored schema change is adding required **`approvals.state.pending.overdueAt: number`** in approval/states.ts. Approval's rejected reason was already in its state. No plan, approver, watermark or other field moved between row and union. The isolated counter and source/receiver schemas are test fixtures only; generated files are unchanged.

This is a fresh-schema port. A populated backend needs a migration for pending approvals and pending timers from `machines.fire` to `machines.deliver`, together with any library-table compatibility checks, before deployment. Existing pending rows cannot just omit the new field. No backend was started and no migration was performed.

## Checks and limits

From `scenarios-a/`, I ran:

```bash
npm run typecheck
npm test
npm run lint
npx prettier --write --print-width 150 convex/approval/review.ts convex/approval/approval.test.ts convex/approval/types.check.ts convex/order/types.check.ts convex/isolationProbe.fixture.ts convex/test.code.ts convex/v6.test.ts scripts/measure.ts
npm run measure -- --write
npm run diagrams
npm run check
```

The final `npm run check` passes both TypeScript projects, **90 tests in 9 files**, v6 ESLint, **nine state diagrams and three linked diagrams** and the measurement snapshot. Compile probes still require every ts-expect-error to be an actual error; intentionally compiling probes pin the remaining holes. The generated diagrams above and in [docs/diagrams.md](docs/diagrams.md) come from the unchanged `convex/lib/mermaid.ts`. Diagram source freshness is checked; no Mermaid images were rendered.

Tests use convex-test, fake time, the real scenario definitions, scheduled actions and timer/delivery handlers. New probes cover receiver sub-transaction rollback including a scheduled job, a downstream rollback beneath a timer, frozen inputs, unavailable effect runners, operator branding, same-kind stale cancellation intentions after renewal, escalated reassignment and narrowed error handling. Malformed JavaScript is injected only in tests. This is not a production migration, external provider test or latency/throughput/contended-workload benchmark.
