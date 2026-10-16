# Scenarios A on v5

I ported all five scenarios against the unchanged v5 library. Their business flows and all 60 existing tests still pass, with assertions updated for v5's intentional contract changes. There are now **76 tests in 8 files**, plus compile-time probes.

**v5 is safer, but this port is larger.** App code grows **1,332 → 1,394 code lines, 4.7%**. Normalizing both versions gives **1,324 → 1,391, 5.1%**. Verdicts stay unchanged: order and subscription fit with a provider-inbox pattern; approval, ticket and jobs fit as is. Outside orchestration remains **two workaround incidences and 20 physical LOC**. Approval loses its artificial deadline field; jobs stop writing heartbeat history. No scenario becomes unexpressible.

```bash
cd scenarios-a
npm run check               # both TypeScript projects, tests, v5 lint, diagrams and measurements
npm run diagrams            # uses the unchanged convex/lib/mermaid.ts
npm run measure             # v4 and v5 raw and normalized counts
npm run measure -- --write  # intentionally refresh docs/measurements.json
```

Dependencies resolve from the root. No library or `scenarios-b/` file was edited. No backend, deployment, codegen or commit was needed. Everything is left uncommitted here for the orchestrator.

## v2 → v3 → v4 → v5

A code line has code after comments and blanks are removed. Machine files include `states.ts` and machine modules. Endpoint/helper files include providers, stock logic and endpoints. Shared infrastructure is counted once. Tests, type probes, fixtures, generated code, tooling and the library are excluded, using the same file sets and counting as v4.

The measurement script pins **`8442a6436391127fb9464b791d15c261ef653053`**, HEAD before this work. That commit contains v5's library and the unchanged v4 scenario source. The script recounts v4 through path-scoped `git show`; it does not execute the incompatible v4 library. v3's measured figures are preserved from that commit's snapshot, originally measured at `eb21b2059a7188e169649d53140c5ec72e6bb39b`. v2 is the recorded historical baseline, not a new source measurement.

| Scenario | Machine LOC, v2 → v3 → v4 → v5 | Endpoint/helper LOC, v2 → v3 → v4 → v5 | Scenario LOC, v2 → v3 → v4 → v5 | Outside workarounds, v2 → v3 → v4 → v5 | Verdict, v2 → v3 → v4 → v5 |
| --- | --- | --- | --- | --- | --- |
| Order | 235 → 209 → 222 → 242 | 106 → 102 → 94 → 92 | 341 → 311 → 316 → 334 | 3 → 1 → 1 → 1 | Pattern → pattern → pattern → **pattern** |
| Subscription | 236 → 217 → 199 → 212 | 95 → 80 → 49 → 49 | 331 → 297 → 248 → 261 | 4 → 1 → 1 → 1 | Pattern* → pattern → pattern → **pattern** |
| Approval | 231 → 195 → 185 → 190 | 70 → 56 → 51 → 51 | 301 → 251 → 236 → 241 | 2 → 0 → 0 → 0 | Pattern* → as is → as is → **as is** |
| Ticket | 198 → 180 → 177 → 189 | 59 → 52 → 26 → 26 | 257 → 232 → 203 → 215 | 3 → 1 → 0 → 0 | Pattern, strained → pattern → as is → **as is** |
| Jobs | 163 → 137 → 139 → 150 | 73 → 60 → 57 → 57 | 236 → 197 → 196 → 207 | 4 → 0 → 0 → 0 | Pattern* → as is → as is → **as is** |
| Five scenarios | 1,063 → 938 → 922 → 983 | 403 → 350 → 277 → 275 | 1,466 → 1,288 → 1,199 → 1,258 | 16 → 3 → 2 → 2 | |
| Shared infrastructure | | | 194 → 93 → 133 → 136 | | |
| **All app code** | | | **1,660 → 1,381 → 1,332 → 1,394** | **16 → 3 → 2 → 2** | |

“Pattern” means fits with a pattern. “As is” means native starts, effects, guards, links, joins and timers express the implemented flow without outside orchestration. Independent machines on a row and indexed joins are supported shapes, not extra workarounds. Verdicts do not mean every ordinary app field is protected. The v2 asterisks were dated subscription timers, approval fan-out and growing job backoff.

The corrected v3 shared count stays 93. Its older README claimed 102, but nine lines were absent from its tracked source. I have not restored that inaccurate grand total.

### Formatting and attribution

Comments are removed before formatting both sides with Prettier 3.9.10 at 150 columns. No API declarations are subtracted.

| Scenario | Normalized machine LOC, v4 → v5 | Normalized endpoint/helper LOC, v4 → v5 | Normalized scenario LOC, v4 → v5 |
| --- | --- | --- | --- |
| Order | 222 → 242 | 94 → 92 | 316 → 334 |
| Subscription | 199 → 212 | 49 → 49 | 248 → 261 |
| Approval | 179 → 187 | 51 → 51 | 230 → 238 |
| Ticket | 177 → 189 | 26 → 26 | 203 → 215 |
| Jobs | 139 → 150 | 57 → 57 | 196 → 207 |
| Shared | | | 131 → 136 |
| **All app code** | **916 → 980** | **277 → 275** | **1,324 → 1,391** |

Separate event-label maps account for much of the machine growth: moving labels off existing transition lines adds lines even when duplicate labels disappear. Explicit refusal policies, the declared child start event and operator queries also cost code. Renaming sendServer does not remove an endpoint. Approval's simpler timer does not offset the additions. This is not a latency or throughput benchmark.

Birth endpoints use `startEvents.<role>` for an optional event argument; omission preserves the old fixed-event convenience API. Row endpoints use `events.<role>`, which excludes births. This compatibility choice is counted in endpoint code.

### Outside workarounds

| Scenario | Incidences, v4 → v5 | Outside orchestration LOC, v4 → v5 | What remains |
| --- | --- | --- | --- |
| Order | 1 → 1 | 1 → 1 | Provider event-ID dedupe at the endpoint |
| Subscription | 1 → 1 | 3 → 3 | The same scoped provider inbox |
| Approval | 0 → 0 | 0 → 0 | None |
| Ticket | 0 → 0 | 0 → 0 | None in its business flow |
| Jobs | 0 → 0 | 0 → 0 | None |
| Shared helper and declaration | | 16 → 16 | `lib/webhooks.ts`, 15 LOC; providerEvents, 1 |
| **Total** | **2 → 2** | **20 → 20** | |

The script selects endpoint conditional spans, counts the shared helper once physically, and attributes an incidence to each scenario using it. Pricing, stock, proration, roles, joins and constant fragments are business logic. Approval's old deadline field was inside its machine, so removing it does not change the outside count. Forced operator purge is tested, not an uncounted business endpoint follow-up.

## 1. Order

**Verdict: fits with a pattern.** Payment and fulfillment share a row and PLACE starts both. Stock stays in payment's start effect; all sibling starts pass before effects run. Scheduled provider actions and requesting states remain. The internal webhook uses branded send and the same scoped inbox.

Manual CANCEL and provider CAPTURE_FAILED use **rollback**: voiding payment must cancel fulfillment atomically. NEVER_PAID uses **ignore**, required for a timer: expiry and restocking stand if fulfillment refuses, and an ignored history fact exposes the mismatch. RETURNED uses **rollback** because restocking and entering refunding must be atomic. The divergent-fulfillment probe proves manual cancellation rolls back stock, then expiry completes and records the refusal. Ignoring a refusal does not reconcile the two machines.

SHIP now explains its payment guard without tracking data; malformed supplied inspection data is rejected. PLACE disappears from row inspection. Internal code creating Ana's order must still carry Ana's identity. No production creator needed a role bypass.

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
  state "Awaiting payment" as awaiting
  state "Authorised" as authorised
  authorised : authorisationId
  state "Capturing" as capturing
  capturing : authorisationId
  state "Captured" as captured
  captured : chargeId, capturedAt
  state "Refunding" as refunding
  refunding : chargeId
  state "Refunded" as refunded
  refunded : chargeId, refundedAt
  state "Voided" as voided
  voided : reason, voidedAt
  [*] --> awaiting : PLACE (customer) / reserve
  awaiting --> authorised : AUTHORISED (server) / hold
  awaiting --> voided : NEVER_PAID after 30 minutes / expireUnpaid, sends ORDER_CANCELLED to fulfillment (ignore)
  awaiting --> voided : CANCEL (customer) / cancelFree, sends ORDER_CANCELLED to fulfillment (rollback)
  authorised --> capturing : WINDOW_CLOSED after 30 minutes / requestCapture
  authorised --> voided : CANCEL (customer) / cancelFree, sends ORDER_CANCELLED to fulfillment (rollback)
  capturing --> captured : CAPTURED (server) / recordCapture
  capturing --> voided : CAPTURE_FAILED (server) / decline, sends ORDER_CANCELLED to fulfillment (rollback)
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
  state "Unfulfilled" as unfulfilled
  state "Packed" as packed
  packed : packedAt
  state "Shipped" as shipped
  shipped : carrier, trackingNumber, shippedAt
  state "Delivered" as delivered
  delivered : trackingNumber, deliveredAt
  state "Returned" as returned
  returned : trackingNumber, returnedAt
  state "Cancelled" as cancelled
  cancelled : cancelledAt
  [*] --> unfulfilled : PLACE (customer)
  unfulfilled --> packed : PACK (warehouse) [windowClosed] / pack
  unfulfilled --> cancelled : ORDER_CANCELLED from payment / cancel
  packed --> shipped : SHIP (warehouse) [paymentCaptured] / ship
  packed --> cancelled : ORDER_CANCELLED from payment / cancel
  shipped --> delivered : DELIVERED (warehouse) / deliver
  delivered --> returned : RETURN_RECEIVED (warehouse) / receiveReturn, sends RETURNED to payment (rollback)
  returned --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## 2. Subscription

**Verdict: fits with a pattern.** Trials, proration, dated dunning, grace and pause/resume remain native. Webhook identity and ordering remain app responsibilities: seven expanded transitions name newer, four effects call applied, and a direct branded send moves the same watermark. Normally refused events remain in the inbox; exceptions roll their receipt back. Duplicates still return duplicate status rather than replaying the original result.

A spread carrying nextRetryAt into charging is now a compile error. A cast verifies runtime rollback, one failed timer delivery, overdueTimers discovery and successful rearm after fixing the effect. A separate unknown-field spread still compiles and fails at runtime. History still cannot identify the rules behind an older step.

Plain plan and providerEventAt remain writable. A guarded patch can bypass proration or poison the watermark; expectedState still misses a plan-only change. Those regression tests remain visible. Constants share cancellation and renewal, but new states still need explicit applicability decisions.

<!-- diagram:subscription -->
```mermaid
stateDiagram-v2
  direction LR
  state "Trialing" as trialing
  state "Active" as active
  active : periodStart, periodEnd
  state "Past due" as past_due
  past_due : invoiceId, failedAt, retries, nextRetryAt
  state "Retrying the charge" as charging
  charging : invoiceId, failedAt, retries
  state "Grace period" as grace
  grace : invoiceId, endsAt
  state "Paused" as paused
  paused : resumeAt
  state "Canceled" as canceled
  canceled : canceledAt, reason
  [*] --> trialing : SUBSCRIBE (customer)
  trialing --> active : TRIAL_OVER after 14 days / startPeriod
  trialing --> trialing : CHANGE_PLAN (customer) [otherPlan] / switchPlan
  trialing --> canceled : CANCEL (customer) / cancelRequested
  active --> active : RENEWED (server) [newer] / renew
  active --> past_due : PAYMENT_FAILED (server) [newer] / startDunning
  active --> active : CHANGE_PLAN (customer) [otherPlan] / prorate
  active --> paused : PAUSE (customer) [futureDate] / pause
  active --> canceled : CANCEL (customer) / cancelRequested
  past_due --> charging : RETRY_DUE at nextRetryAt / retryCharge
  past_due --> active : RENEWED (server) [newer] / renew
  past_due --> canceled : CANCEL (customer) / cancelRequested
  charging --> past_due : PAYMENT_FAILED (server) [1. newer, retriesLeft] / nextRetry
  charging --> grace : PAYMENT_FAILED (server) [2. newer] / startGrace
  charging --> active : RENEWED (server) [newer] / renew
  charging --> canceled : CANCEL (customer) / cancelRequested
  grace --> canceled : GRACE_OVER at endsAt / cancelUnpaid
  grace --> active : RENEWED (server) [newer] / renew
  grace --> canceled : CANCEL (customer) / cancelRequested
  paused --> active : RESUME_DUE at resumeAt / resume
  paused --> active : RESUME (customer) / resume
  paused --> canceled : CANCEL (customer) / cancelRequested
  canceled --> [*]
```
<!-- /diagram -->

## 3. Approval

**Verdict: fits as is.** SUBMIT declares `creates: { machine: "approval", event: "REQUEST" }`. REQUEST stays child-only, and the final decision uses the same indexed join. Decisions use **rollback** when telling the review; an approver must not finish silently. ROUND_CLOSED fan-out uses **ignore** because decided approvals may refuse it.

REASSIGN explicitly re-enters pending, restarting its native 48-hour after timer. The artificial overdueAt field and deadline construction disappear. The existing test crosses the original deadline after reassignment and confirms only the unreassigned approver escalates. There was no reason to invent a periodic reminder.

Wrong-table targets still compile, but now fail with LINK_TARGET before delivery. Missing REJECTED payload fields still compile and fail on first delivery with INVALID_EVENT. Both tests preserve decisions, history and timers. The fan-out probe verifies payload resolution per target, even for a refusing target, plus the sender in from and the review's already-updated row. from.id remains string. A guarded approverId patch still bypasses REASSIGN and its notification.

<!-- diagram:links:review -->
```mermaid
flowchart LR
  review["review<br/>documents.state"]
  approval["approval<br/>approvals.state"]
  review -->|"creates by REQUEST"| approval
  review -.->|"ROUND_CLOSED (ignore)"| approval
  approval -.->|"APPROVED (rollback)"| review
  approval -.->|"REJECTED (rollback)"| review
```
<!-- /diagram -->

<!-- diagram:review -->
```mermaid
stateDiagram-v2
  direction LR
  state "Draft" as draft
  state "In review" as in_review
  in_review : round, submittedAt
  state "Approved" as approved
  approved : round, approvedAt
  state "Rejected" as rejected
  rejected : round, rejectedBy, reason, rejectedAt
  [*] --> draft : CREATE (owner)
  draft --> in_review : SUBMIT (owner) [hasApprovers] / submit, creates a approval by REQUEST
  in_review --> approved : APPROVED from approval [1. allApproved] / approve
  in_review --> in_review : APPROVED from approval [else]
  in_review --> rejected : REJECTED from approval / reject, sends ROUND_CLOSED to approval (ignore)
  rejected --> in_review : SUBMIT (owner) [hasApprovers] / submit, creates a approval by REQUEST
  approved --> [*]
```
<!-- /diagram -->

<!-- diagram:approval -->
```mermaid
stateDiagram-v2
  direction LR
  state "Pending" as pending
  state "Escalated" as escalated
  escalated : escalatedAt
  state "Approved" as approved
  approved : decidedAt
  state "Rejected" as rejected
  rejected : reason, decidedAt
  state "Not needed" as cancelled
  cancelled : cancelledAt
  [*] --> pending : REQUEST from review / request
  pending --> approved : APPROVE (approver) / approve, sends APPROVED to review (rollback)
  pending --> rejected : REJECT (approver) / reject, sends REJECTED to review (rollback)
  pending --> pending : REASSIGN (manager) [notOnRound] / reassign
  pending --> cancelled : ROUND_CLOSED from review / close
  pending --> escalated : OVERDUE after 2 days / escalate
  escalated --> approved : APPROVE (approver) / approve, sends APPROVED to review (rollback)
  escalated --> rejected : REJECT (approver) / reject, sends REJECTED to review (rollback)
  escalated --> pending : REASSIGN (manager) [notOnRound] / reassign
  escalated --> cancelled : ROUND_CLOSED from review / close
  approved --> [*]
  rejected --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## 4. Ticket

**Verdict: fits as is.** OPEN starts lifecycle and both SLA clocks on one row. All lifecycle-to-clock links use **ignore**: a response, pause, solve or reopen remains a fact after a clock finishes. Ignored refusals are separate history facts with reasons. Pause/resume, reopening and auto-close cancellation still pass.

Purge has a concrete cost. Public purge is refused; live siblings require internal force. Force removes all sibling timers and records all three purges. A closed ticket whose resolution was met still needs force, because that clock structurally accepts REOPENED even though the closed lifecycle cannot send it. A closed ticket with both clocks breached can purge normally. Both paths are tested. The smallest local answer is an internal `{ force: true }` call after verifying lifecycle closure, not another orchestration endpoint.

A plain priority patch still does not move clocks. This inherited scenario has no reprioritization event.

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
  state "Open" as open
  state "Waiting on the customer" as pending_customer
  pending_customer : askedAt
  state "On hold" as on_hold
  on_hold : reason
  state "Solved" as solved
  solved : solvedAt
  state "Closed" as closed
  closed : closedAt
  [*] --> open : OPEN (customer)
  open --> open : AGENT_REPLY (agent), sends RESPONDED to firstResponse (ignore)
  open --> pending_customer : ASK_CUSTOMER (agent) / ask, sends RESPONDED to firstResponse (ignore), sends PAUSE to resolution (ignore)
  open --> on_hold : HOLD (agent) / hold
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
  state "Due" as due
  due : dueAt
  state "Met" as met
  met : respondedAt
  state "Breached" as breached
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
  state "Running" as running
  running : dueAt
  state "Paused" as paused
  paused : remainingMs
  state "Breached" as breached
  breached : breachedAt
  state "Met" as met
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

**Verdict: fits as is.** Branded internal endpoints claim jobs and receive reports; owner cancellation remains role-checked. Attempt guards reject late workers. Backoff remains 1/4/16 seconds and four runs maximum. The watchdog remains at its movable deadline; a periodic check would change its semantics.

Jobs use **history: false** because there is no job-history reader. Tests prove births, claims and heartbeats write no step history while purge still records a diagnostic. The other eight machines retain audit logs. Five heartbeats still cancel five scheduled jobs and replace five timer rows. V5 removes the history write, not the scheduler work.

Internal operators still cannot inspect server-only START. Attempting a claim explains the limit but can write, so it is no replacement for read-only inspection. Claims still scan the oldest 50 queued rows and can miss eligible work beyond that range. This inherited policy is not a global fairness guarantee.

<!-- diagram:job -->
```mermaid
stateDiagram-v2
  direction LR
  state "Queued" as queued
  queued : attempt
  state "Running" as running
  running : attempt, workerId, startedAt, deadline
  state "Backing off" as retrying
  retrying : attempt, lastError, retryAt
  state "Succeeded" as succeeded
  succeeded : attempt, output, finishedAt
  state "Failed" as failed
  failed : attempts, error, failedAt
  state "Cancelled" as cancelled
  cancelled : cancelledAt
  [*] --> queued : ENQUEUE (owner) / enqueue
  queued --> running : START (server) [underLimit] / claim
  queued --> cancelled : CANCEL (owner) / cancel
  running --> running : HEARTBEAT (server) [currentRun] / beat
  running --> succeeded : SUCCEEDED (server) [currentRun] / succeed
  running --> retrying : FAILED (server) [1. currentRun, retriesLeft] / backOff
  running --> failed : FAILED (server) [2. currentRun] / giveUp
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

## Re-testing v4's ten ranked gaps

Each row maps to the numbered gap in the previous README. The evidence uses real scenario flows or an explicitly isolated probe.

| v4 gap | v5 finding | Test or probe |
| --- | --- | --- |
| 1. Birth events, missing inspection payloads, server inspection | **Partly fixed.** Five births disappear; validators split; SHIP's row-only guard answers. Internal START inspection remains unavailable. | writeGuard.test.ts five inspections; order shipping test; job limit test and job/types.check.ts |
| 2. Safe reuse | **The chosen constant solution works.** as const fragments spread safely, narrow effects and expand diagrams. State applicability is still manual. | links.test.ts checks intended state sets in all five; scenario type probes and diagrams |
| 3. History policy | **Off and bounded pruning fixed.** Job steps are off, diagnostics survive, and pruning preserves the provider inbox. Retention scheduling and rules identity remain app choices. | v5.test.ts job-history, 504-row pruning, periodic/refused timer tests; subscription old-row test |
| 4. Typed links | **Not fixed statically.** Wrong IDs and missing fields compile. Runtime target-table validation improves; per-target payload/from work. | approval/types.check.ts; bad-link rollback and per-target/from tests |
| 5. Common owned fields | **Not fixed.** Plain plan/approver writes bypass events; plan changes escape expectedState. | writeGuard.test.ts bypasses; subscription stale-plan test; type probes |
| 6. Provider inbox | **Not fixed.** Both boundary patterns remain with target/payload comparison and rejected-delivery policy. | Order duplicate/reuse/cross-order tests; subscription duplicate/order tests; pruning probe |
| 7. Movable deadlines | **Not fixed.** Five heartbeats cancel five jobs; reassignment replaces its timer through native re-entry. No latency benchmark. | Job heartbeat scheduled-job count; approval fresh-48-hours test |
| 8. Event-wide bookkeeping | **Not fixed.** Seven newer checks and four applied calls remain; future paths can forget them. | Subscription rules/effects; direct-send watermark, ordering and dunning tests |
| 9. Re-entry and exact results | **Re-entry and known cross-state fields fixed.** Unknown spread fields still require runtime validation. | Approval reassignment; subscription/types.check.ts and both bad-spread runtime tests |
| 10. Failed-timer recovery view | **View fixed, recovery manual.** overdueTimers lists failed jobs with due time/jobState, not exception text. Fix-and-rearm works. | Subscription failed-delivery/overdue/rearm test; independent timer probes in v5.test.ts |

The timer-only fixture proves stay-put after timers repeat, refused timers are spent and recorded with history off, and explicit re-entry restarts both after timers, including one already refused. No scenario needed a periodic business timer. Definition probes reject missing refusal policies, start sends, start creates and rollback two links down a timer chain.

## Re-testing v4's eight new problems

| v4 problem | v5 result |
| --- | --- |
| Links less typed | **Remains**, with better LINK_TARGET runtime diagnostics. Both bad approval links still compile and roll back when delivered. |
| Shared-field protection/staleness | **Remains.** Both bypasses and the plan snapshot hole still reproduce. |
| Birth events in row APIs | **Fixed.** All five row inspections hide them. Sibling birth/caller declarations still repeat in order and ticket. |
| Internal boundary depends on lint | **Fixed.** The removed rule is absent. Types/runtime enforce the brand, including destructured send and server create; internal birth still runs role checks. |
| Mandatory unbounded history while dedupe is app code | **Step-history mandate fixed; pruning provided.** Diagnostic and inbox retention still need policy. |
| Failed timers require intervention | **Still true**, now with an overdue view. Renamed/removed timer events still need migration policy. |
| Same-kind to does not re-enter | **Fixed.** Approval removes its workaround field; the independent probe checks every after timer resets. |
| Groups replaced by repeated applicability | **Official constant pattern works**, but no exhaustive all-live-states check was added. |

## Still missing, ranked by recurrence

Counts distinguish exposure in definitions from reproduced failures. The first two are maintenance/presentation costs, not missing lifecycle expressiveness.

1. **Exhaustive shared-rule applicability, five scenarios.** New states can omit CANCEL or SOLVE. Local answer: explicit spreads and a manifest coverage test. Optional library change: a typed fragment naming its applicable states, with overlap/coverage checks, expanded before execution and diagrams. No implicit group arrows are needed.
2. **State-specific event explanations, four scenarios.** Subscription renewal/failure, approval's last/early join, job retry/final failure and ticket replies lose distinct transition labels. Local answer: neutral event labels and numbered guarded alternatives. Library change: a transition explanation separate from the stable event label.
3. **Typed link contracts, three linked scenarios exposed; approval reproduces both holes.** Local answer: runtime validation and rollback tests. Library change: catalog-aware links preserving receiver table IDs and exact event payloads. A typed sender ID would also remove normalization when reading from.id.
4. **Protected common fields, two scenarios.** Plan/approver changes remain outside write protection and stale comparison. Repeating these fields in every union member is the local safe alternative; this port preserves v4's representation and its explicit regression tests. Library change: declared owned fields protected and included in concurrency snapshots.
5. **Provider inbox policy, two scenarios.** The 20-LOC scoped boundary remains. Library change: an optional inbox helper/table factory with target/payload checks, rejected-delivery policy, retention and explicit result replay, independent of history pruning.
6. **Movable-deadline churn, two scenarios.** Local timers are correct but cancel/reschedule on heartbeats and reassignment. Library change: retain the existing wakeup when a deadline moves later, rescheduling only when it wakes early; moving earlier must still schedule promptly. Measure actual backend cost before promising speed.
7. **Server-event inspection, one scenario.** Job operators cannot ask why START is blocked without attempting a send. Library change: branded internal inspection supporting server events and trial payloads through the same decision path.
8. **Event-wide watermark policy, one scenario, seven transitions/four effects.** Local answer: repeated newer/applied. Library change: a declared event/group guard and post-success hook, shared with inspection.
9. **Rules identity in history, one explicit subscription probe.** An old row's steps do not identify the rules used. Library change: optional rules version or manifest digest on history facts. No speculative audit table was added.
10. **Unknown effect fields through spreads, one scenario.** Known other-state fields are rejected; unknown keys can still compile. Local answer: construct state fields explicitly and keep runtime validation. Library change: opt-in exact-return helper or implementation inference that preserves extra keys without worsening callback errors.
11. **Unattended timer recovery/migration, one injected failure; all five scenarios use timers.** Local answer: overdue view and manual rearm after fixing the cause. Library change if unattended operation is needed: explicit bounded retries and a documented migration/reconciliation path for renamed events. One-delivery is an intentional policy, not a retry promise.

## New costs and problems introduced by v5

- **Brand: setup and test cost, no new production workflow.** Order, subscription and jobs already had internal provider/worker endpoints. They retain them and use one branded builder. Internal order creation must now carry the customer's identity; unauthenticated internal creation is refused. No production path needed a bypass or a new server start event. Direct server tests need a branded helper, excluded from app counts.
- **Required policies force an order-expiry tradeoff.** V4 could roll back a refusing fulfillment; v5 requires expiry to ignore and record it. Manual cancellation and returns still roll back. This avoids a wedged autonomous step but can leave divergence requiring reconciliation. The catalog conservatively rejects rollback on any transition reachable down a timer chain; the two-hop probe demonstrates it. No conditional-policy workaround was needed.
- **Caught errors abort the entire mutation.** An injected cancellation error is caught after stock writes; even the handler's subsequent notification rolls back. No production handler catches machine errors, so this port pays no production code cost. A future webhook needing a durable failure receipt must record it in a separate transaction, for example from an outer action.
- **Purge finality can differ from business closure.** A closed ticket with a met resolution clock needs internal force. The smallest local answer is the force option after checking closure. A final/purge predicate or an explicit terminal clock event would express row-level business finality more precisely.
- **Labels lose branch-specific copy.** Four scenarios use neutral labels; numbered alternatives keep diagrams accurate. Separate maps contribute to the measured growth.
- **Thin results move diagnostics into reads.** All three linked scenarios replace sent-result assertions with receiver/history assertions. No production caller consumed sent/created, so no outside follow-up was added. Clients that need link detail must query history.
- **Start sends/creates are prohibited.** None of the five needed either. Approval creates from SUBMIT, not CREATE, so this restriction costs no workaround here.

There is no new outside orchestration workaround or newly unexpressible scenario. These are observed contract and maintenance costs, not invented correctness failures.

## Schema changes and migration boundary

The only app-authored schema edit removes **approvals.state.pending.overdueAt** in approval/states.ts, approved for this lab. Pending now holds only kind; its timer uses after. Existing machineTables spreads resolve to the unchanged v5 history kind/reasons and timer indexes/order. No other subscription/approval field moved into or out of a union.

The counter fixture and the sources/receivers catalog probe have isolated test-only schemas, not deployed app tables. Generated files are kept unchanged. This is a fresh-schema port: populated backends need separate state/history/timer migrations before deployment. No migration was performed.

## Checks and limits

From scenarios-a/, I ran these exact commands:

```bash
npm run typecheck
npm test
npm run lint
npm run measure -- --write
npm run diagrams
npm run check
```

The final check passes both TypeScript projects, **76 tests in 8 files**, v5 ESLint, all **nine state diagrams and three linked diagrams**, and the saved measurement snapshot. The diagrams above and in [docs/diagrams.md](docs/diagrams.md) use the unchanged library's convex/lib/mermaid.ts. Source freshness is checked; Mermaid images were not rendered.

Tests use convex-test, fake time, real scenario definitions, scheduled actions and timer handlers. Deliberately malformed links/effects and isolated timer fixtures exercise negative contracts. Expected compile errors must fail; intentionally compiling probes document remaining holes. No live backend, external provider, contention, latency or throughput benchmark was run.
