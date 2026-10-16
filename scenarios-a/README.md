# Scenarios A on v4

I finished the five ports against the unchanged library in `../convex/lib/machine.ts`. All nine machines use v4's catalog, start transitions, caller roles, whole-state effects and declared links. Timers and history use `...machineTables` in this app's schema. There is no component, request receipt, group or timer-retry adapter left in the port.

v4 improves where the work lives more than how much code there is. Stock reservation and initial SLA deadlines now belong to starts, a declared link cannot be forgotten by an effect, and an ignored link refusal survives in the sender's history. It also moves work back into the app: webhook dedupe, timer recovery and history retention. Its suggested treatment of shared data loses protections that v3 had.

```bash
cd scenarios-a
npm run check               # both TypeScript projects, tests, v4 lint, generated diagrams and measurements
npm run diagrams            # uses the root's convex/lib/mermaid.ts
npm run measure             # raw and normalized counts against the pinned v3 source
npm run measure -- --write  # refresh docs/measurements.json after an intentional code change
```

Dependencies and binaries resolve from the root's `node_modules`, as in the v3 port. These commands run from this folder and do not run the root check or touch `scenarios-b/`. No local backend was needed or started. The generated API types were adapted locally; I did not deploy or run Convex codegen.

## v2 → v3 → v4

A code line has code after comments and blank lines are removed. Machine files include `states.ts` and each machine module. Endpoints/helpers include the rest of each scenario's production folder, including provider actions and stock logic. Tests, type probes, generated files and tooling are excluded. Shared app infrastructure is counted once, separately; the library itself is excluded on both sides.

v2's figures and verdicts are the recorded baseline in the v3 README. v3 is measured from the exact source at `eb21b2059a7188e169649d53140c5ec72e6bb39b`, the starting commit, through path-scoped `git show`. The script pins that revision so committing this port will not turn its baseline into v4. v3 was not executed against the incompatible v4 library.

| Scenario | Machine LOC, v2 → v3 → v4 | Endpoint/helper LOC, v2 → v3 → v4 | Scenario LOC, v2 → v3 → v4 | Outside workarounds, v2 → v3 → v4 | Verdict, v2 → v3 → v4 |
| --- | --- | --- | --- | --- | --- |
| Order | 235 → 209 → 222 | 106 → 102 → 94 | 341 → 311 → 316 | 3 → 1 → 1 | Pattern → pattern → **pattern** |
| Subscription | 236 → 217 → 199 | 95 → 80 → 49 | 331 → 297 → 248 | 4 → 1 → 1 | Pattern* → pattern → **pattern** |
| Approval | 231 → 195 → 185 | 70 → 56 → 51 | 301 → 251 → 236 | 2 → 0 → 0 | Pattern* → as is → **as is** |
| Ticket | 198 → 180 → 177 | 59 → 52 → 26 | 257 → 232 → 203 | 3 → 1 → 0 | Pattern, strained → pattern → **as is** |
| Jobs | 163 → 137 → 139 | 73 → 60 → 57 | 236 → 197 → 196 | 4 → 0 → 0 | Pattern* → as is → **as is** |
| Five scenarios | 1,063 → 938 → 922 | 403 → 350 → 277 | 1,466 → 1,288 → 1,199 | 16 → 3 → 2 | |
| Shared app infrastructure | | | 194 → 93 → 133 | | |
| **All app code** | | | **1,660 → 1,381 → 1,332** | **16 → 3 → 2** | |

`Pattern` means fits with a pattern. `As is` means native states, guards, effects, starts, links and timers express the scenario without an outside orchestration workaround. Independent machines on one row and an indexed join are supported shapes, not extra workarounds. A verdict covers the implemented flows, not a claim that all writes to app fields are safe. No scenario is unexpressible on v4. The v2 asterisks were the subscription's dated timers, approval's fan-out and jobs' growing backoff.

The old README's per-scenario v3 counts reproduce exactly. Its shared subtotal was 102; only 93 lines exist in the tracked baseline under the stated scope. In particular, it described `convex/timers.ts`, but that path is absent from the starting commit. I have not invented nine missing lines to preserve its 1,390-line grand total.

Net change from the actual v3 source: **49 fewer lines, 3.5%**. Machine code saves just 16 lines, 1.7%. Endpoints/helpers save 73, while shared code grows by 40. The order grows by five lines, and jobs barely change. The subscription and ticket account for most of the saving.

### Check the effect of formatting

The second measurement removes comments, then formats both versions with Prettier 3.9.10 at 150 columns. This is not the old v2 report's "like for like" subtraction of API declarations. There is no normalized v2 source measurement here.

| Scenario | Normalized machine LOC, v3 → v4 | Normalized endpoint/helper LOC, v3 → v4 | Normalized scenario LOC, v3 → v4 |
| --- | --- | --- | --- |
| Order | 209 → 222 | 99 → 94 | 308 → 316 |
| Subscription | 217 → 199 | 80 → 49 | 297 → 248 |
| Approval | 188 → 179 | 54 → 51 | 242 → 230 |
| Ticket | 180 → 177 | 52 → 26 | 232 → 203 |
| Jobs | 137 → 139 | 60 → 57 | 197 → 196 |
| Shared | | | 93 → 131 |
| **All app code** | **931 → 916** | **345 → 277** | **1,369 → 1,324** |

That still saves only **3.3%**. The improvement is not a dramatic reduction in machine definitions. See [the reproducible measurement script](scripts/measure.ts) for the exact file sets and [the saved results](docs/measurements.json).

### The outside workarounds

Count a helper or endpoint follow-up only when it compensates for a library gap. A shared helper counts once per scenario needing it for the workaround count, but its physical lines count once. Authentication checks, pricing, stock accounting, proration and querying a join remain app business logic. Named transition fragments stay inside machine definitions and are not counted as outside workarounds.

| Scenario | v3 outside workaround | v4 outside workaround | Outside orchestration LOC, v3 → v4 |
| --- | --- | --- | --- |
| Order | Reserve stock in `placeOrder` before creating either machine | Dedupe the provider's event ID at the endpoint | 1 → 1, plus the shared helper below |
| Subscription | Endpoint updates `providerEventAt` after the step | Dedupe the provider's event ID at the endpoint | 7 → 3, plus the shared helper below |
| Approval | None | None | 0 → 0 |
| Ticket | `clocksFor`, called by every creator | None | 8 → 0 |
| Jobs | None | None | 0 → 0 |
| Shared | None | `lib/webhooks.ts`, 15 LOC, and `providerEvents`, 1 LOC | 0 → 16 |
| **Physical total** | **3 workaround incidences** | **2 workaround incidences** | **16 → 20 LOC** |

These spans are selected by the measurement script, not estimated. The stock's ordinary business logic is excluded: the v3 workaround is the endpoint call that every creator had to remember. `clocksFor` and `noteProviderEvent` exist to assemble or finish a step, so their helpers are included in full. The v4 conditional spans include their successful send expression. Fewer workaround incidences does not mean less workaround code.

Moving `plan` and `approverId` onto ordinary row fields was already possible on v3. Those savings reflect adopting v4's recommendation, not a new library capability.

The watermark's endpoint follow-up is gone because four webhook effects now call `applied`. That was possible on v3 too; it is a port cleanup, not a new v4 capability. It still has to be repeated, so it remains a gap inside the machine.

## 1. Order

**Verdict: fits with a pattern.** Payment and fulfillment remain two machines on the same row. The provider uses requesting states and scheduled actions, and webhook dedupe is now an app boundary pattern. Stock reservation no longer requires an endpoint convention.

The customer's PLACE starts both machines. Payment's start effect takes the stock; any creator, including `createServer`, gets that effect. Every sibling's start is admitted before effects run. Tests show a sibling's role refusal writes nothing, and a later out-of-stock line rolls back earlier stock writes and the whole birth.

CANCEL and expiry declare `fulfillment.ORDER_CANCELLED`. Returning goods declares `payment.RETURNED`. The library delivers them after saving the sender, with rollback on refusal. An effect that omits an old manual `send` can no longer strand the fulfillment. Warehouse/customer roles replace endpoint-only identity checks; `payment.events.server` replaces a second handwritten provider validator.

`firstDelivery` keeps scoped provider IDs and the target plus event. Same-ID redelivery is a duplicate; reusing it for another payload or another order is an error. The helper stores no replayable result, so a duplicate returns `{ status: "duplicate" }`, without v3's `from` and `to`. It records a normally refused delivery too; an exception rolls back its receipt with the step. Real webhook retry policy must account for that distinction.

Remaining costs: starts and roles add more code than declarative links remove here, the link target is now just a string type, and SHIP still says `needs_input` without a tracking payload even though its guard reads only payment state. A hot product still serializes inventory updates through its single row, an app constraint inherited from v3.

<!-- diagram:links:payment -->
```mermaid
flowchart TB
  subgraph payment["payment machine, on orders.paymentState"]
    direction LR
    payment_awaiting["Awaiting payment"]
    payment_authorised["Authorised"]
    payment_capturing["Capturing"]
    payment_captured["Captured"]
    payment_refunding["Refunding"]
    payment_refunded(["Refunded"])
    payment_voided(["Voided"])
    payment_start(( )) --> payment_awaiting
    payment_awaiting --> payment_authorised
    payment_awaiting --> payment_voided
    payment_authorised --> payment_capturing
    payment_authorised --> payment_voided
    payment_capturing --> payment_captured
    payment_capturing --> payment_voided
    payment_captured --> payment_refunding
    payment_refunding --> payment_refunded
  end
  subgraph fulfillment["fulfillment machine, on orders.fulfillmentState"]
    direction LR
    fulfillment_unfulfilled["Unfulfilled"]
    fulfillment_packed["Packed"]
    fulfillment_shipped["Shipped"]
    fulfillment_delivered["Delivered"]
    fulfillment_returned(["Returned"])
    fulfillment_cancelled(["Cancelled"])
    fulfillment_start(( )) --> fulfillment_unfulfilled
    fulfillment_unfulfilled --> fulfillment_packed
    fulfillment_unfulfilled --> fulfillment_cancelled
    fulfillment_packed --> fulfillment_shipped
    fulfillment_packed --> fulfillment_cancelled
    fulfillment_shipped --> fulfillment_delivered
    fulfillment_delivered --> fulfillment_returned
  end
  payment_voided -.->|sends ORDER_CANCELLED| fulfillment
  fulfillment_returned -.->|sends RETURNED| payment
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
  awaiting --> voided : NEVER_PAID after 30 minutes / expireUnpaid, sends ORDER_CANCELLED to fulfillment
  awaiting --> voided : CANCEL (customer) / cancelFree, sends ORDER_CANCELLED to fulfillment
  authorised --> capturing : WINDOW_CLOSED after 30 minutes / requestCapture
  authorised --> voided : CANCEL (customer) / cancelFree, sends ORDER_CANCELLED to fulfillment
  capturing --> captured : CAPTURED (server) / recordCapture
  capturing --> voided : CAPTURE_FAILED (server) / decline, sends ORDER_CANCELLED to fulfillment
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
  delivered --> returned : RETURN_RECEIVED (warehouse) / receiveReturn, sends RETURNED to payment
  returned --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## 2. Subscription

**Verdict: fits with a pattern.** Dated retries, grace, pause/resume and proration fit directly. The webhook's dedupe and ordering watermark remain application patterns.

SUBSCRIBE starts trialing. `plan` is now a required row field, v4's suggested answer for data shared by all states; seven repeated declarations and ten copies through effects go away. CHANGE_PLAN patches it through the guarded db. Roles move account ownership into the machine. CANCEL and the three owing states' RENEWED use named constant transitions instead of groups.

Every webhook transition still needs `newer`, and every successful webhook effect must call `applied` to advance the watermark. Direct `sendServer` now updates it too, tested against an older endpoint webhook. `newer` appears on seven expanded transitions and `applied` in four effects. No library check ensures the next webhook path remembers either.

v3's shared `renew` could return a partial state or nothing, compile, and fail entering active. Both are type errors now. Runtime WRONG_STATE names the machine and effect. Spreading `past_due` into `charging` with a corrected `kind` still compiles with an extra `nextRetryAt`, then fails validation. Its timer delivers once and stays failed until `machines.rearmTimer`; the test fixes the effect and successfully rearms it.

The shared-field move is a tradeoff, not a free simplification. A guarded app mutation can patch `plan` without proration. `expectedState` no longer detects a plan change, because the active state's data stays identical. Both regressions are tested. This port follows v4's proposed representation and records the lost invariant rather than claiming it is protected.

The grace migration remains covered: adding a state requires rules and an exhaustive `hasAccess` decision, but adding RENEWED to grace is still manual. History still cannot identify the rules that made an older step.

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
  charging --> past_due : PAYMENT_FAILED (server) [newer, retriesLeft] / nextRetry
  charging --> grace : PAYMENT_FAILED (server) [newer] / startGrace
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

**Verdict: fits as is.** A document starts as a draft. Its SUBMIT effect creates one approval per approver, through the declared child create and the review-only REQUEST start event. A caller, including `createServer`, cannot invent an approval by sending REQUEST. That closes v3's unrestricted external-create hole.

Each decision links back to the review; the last approval is an indexed join in the same transaction. A rejection fans out ROUND_CLOSED with `onRefused: "ignore"`. Already-decided approvals refuse it, undecided ones cancel, and the review's history records the ignored refusals. No endpoint finishes the step.

Roles replace `isApprover` and `canReassign`. `approverId` moves out of five state members to the row. Reassigning pending to pending does not re-enter it on v4, so a fixed `after` timer would retain the original deadline. The local representation uses `OVERDUE at overdueAt`, and REASSIGN returns a fresh deadline. The test crosses the original deadline and confirms only the unreassigned approval escalates.

Two losses matter. A link's `to` can return an approval ID for a review, and its payload can omit REJECTED's reason; both compile. Runtime tests show the malformed link rolls the decision back, preserving its timer and history. Also, an ordinary guarded patch of `approverId` can hand the decision to someone else without REASSIGN, its manager role or notification. The old state-union representation protected that field.

Early approvals still add `in_review → in_review` history rows. `round` and the join's relation fields were app data on v3 and remain writable; v4 does not add relational integrity. Declared string links remove the old two-way module imports and their constant-initialization problem.

<!-- diagram:links:review -->
```mermaid
flowchart TB
  subgraph review["review machine, on documents.state"]
    direction LR
    review_draft["Draft"]
    review_in_review["In review"]
    review_approved(["Approved"])
    review_rejected["Rejected"]
    review_start(( )) --> review_draft
    review_draft --> review_in_review
    review_in_review --> review_approved
    review_in_review --> review_rejected
    review_rejected --> review_in_review
  end
  subgraph approval["approval machine, on approvals.state"]
    direction LR
    approval_pending["Pending"]
    approval_escalated["Escalated"]
    approval_approved(["Approved"])
    approval_rejected(["Rejected"])
    approval_cancelled(["Not needed"])
    approval_start(( )) --> approval_pending
    approval_pending --> approval_approved
    approval_pending --> approval_rejected
    approval_pending --> approval_pending
    approval_pending --> approval_cancelled
    approval_pending --> approval_escalated
    approval_escalated --> approval_approved
    approval_escalated --> approval_rejected
    approval_escalated --> approval_pending
    approval_escalated --> approval_cancelled
  end
  review_in_review -.->|creates a approval| approval_pending
  review_rejected -.->|sends ROUND_CLOSED| approval
  approval_approved -.->|sends APPROVED| review
  approval_rejected -.->|sends REJECTED| review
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
  draft --> in_review : SUBMIT (owner) [hasApprovers] / submit, creates a approval
  in_review --> approved : APPROVED from approval [allApproved] / approve
  in_review --> in_review : APPROVED from approval
  in_review --> rejected : REJECTED from approval / reject, sends ROUND_CLOSED to approval (a refusal is ignored)
  rejected --> in_review : SUBMIT (owner) [hasApprovers] / submit, creates a approval
  approved --> [*]
```
<!-- /diagram -->

<!-- diagram:approval -->
```mermaid
stateDiagram-v2
  direction LR
  state "Pending" as pending
  pending : overdueAt
  state "Escalated" as escalated
  escalated : escalatedAt
  state "Approved" as approved
  approved : decidedAt
  state "Rejected" as rejected
  rejected : reason, decidedAt
  state "Not needed" as cancelled
  cancelled : cancelledAt
  [*] --> pending : REQUEST from review / request
  pending --> approved : APPROVE (approver) / approve, sends APPROVED to review
  pending --> rejected : REJECT (approver) / reject, sends REJECTED to review
  pending --> pending : REASSIGN (manager) [notOnRound] / reassign
  pending --> cancelled : ROUND_CLOSED from review / close
  pending --> escalated : OVERDUE at overdueAt / escalate
  escalated --> approved : APPROVE (approver) / approve, sends APPROVED to review
  escalated --> rejected : REJECT (approver) / reject, sends REJECTED to review
  escalated --> pending : REASSIGN (manager) [notOnRound] / reassign
  escalated --> cancelled : ROUND_CLOSED from review / close
  approved --> [*]
  rejected --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## 4. Ticket

**Verdict: fits as is, improved from v3's pattern.** The lifecycle and both SLA clocks remain independent machines on one row. OPEN starts all three; each clock's start derives its deadline from priority. `clocksFor` and the creator's responsibility for sibling states are gone. A direct creator with ordinary fields gets the correct normal-priority deadlines and both timers.

AGENT_REPLY, CUSTOMER_REPLY and reopening no longer need effects that only send links. Finished clocks refuse with explicit ignore policy, recorded on the lifecycle's history. Pause/resume retains the remaining resolution time, solving stops it, reopening restarts it, and the seven-day close is canceled when reopened. Agent and customer roles now apply to direct machine calls too.

`remove` is tested on this row: all three machines record removal and both clocks' timers are canceled. It is a low-level removal primitive, not a customer-facing deletion endpoint or a substitute for domain cleanup.

SOLVE is a shared constant applied to all three unsolved states. There is no ambiguous group override in the generated diagram. Clock births require repeated OPEN/customer declarations in all three machines. Changing the plain `priority` field later still does not move the running deadlines, as in v3; there is no reprioritization event in this scenario.

<!-- diagram:links:lifecycle -->
```mermaid
flowchart TB
  subgraph lifecycle["lifecycle machine, on tickets.lifecycleState"]
    direction LR
    lifecycle_open["Open"]
    lifecycle_pending_customer["Waiting on the customer"]
    lifecycle_on_hold["On hold"]
    lifecycle_solved["Solved"]
    lifecycle_closed(["Closed"])
    lifecycle_start(( )) --> lifecycle_open
    lifecycle_open --> lifecycle_pending_customer
    lifecycle_open --> lifecycle_on_hold
    lifecycle_open --> lifecycle_solved
    lifecycle_pending_customer --> lifecycle_open
    lifecycle_pending_customer --> lifecycle_solved
    lifecycle_on_hold --> lifecycle_open
    lifecycle_on_hold --> lifecycle_solved
    lifecycle_solved --> lifecycle_closed
    lifecycle_solved --> lifecycle_open
  end
  subgraph firstResponse["firstResponse machine, on tickets.firstResponseState"]
    direction LR
    firstResponse_due["Due"]
    firstResponse_met(["Met"])
    firstResponse_breached(["Breached"])
    firstResponse_start(( )) --> firstResponse_due
    firstResponse_due --> firstResponse_met
    firstResponse_due --> firstResponse_breached
  end
  subgraph resolution["resolution machine, on tickets.resolutionState"]
    direction LR
    resolution_running["Running"]
    resolution_paused["Paused"]
    resolution_breached(["Breached"])
    resolution_met["Met"]
    resolution_start(( )) --> resolution_running
    resolution_running --> resolution_paused
    resolution_running --> resolution_met
    resolution_running --> resolution_breached
    resolution_paused --> resolution_running
    resolution_paused --> resolution_met
    resolution_met --> resolution_running
  end
  lifecycle_open -.->|sends RESPONDED| firstResponse
  lifecycle_pending_customer -.->|sends RESPONDED| firstResponse
  lifecycle_pending_customer -.->|sends PAUSE| resolution
  lifecycle_solved -.->|sends RESPONDED| firstResponse
  lifecycle_solved -.->|sends SOLVED| resolution
  lifecycle_open -.->|sends RESUME| resolution
  lifecycle_open -.->|sends REOPENED| resolution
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
  open --> open : AGENT_REPLY (agent), sends RESPONDED to firstResponse (a refusal is ignored)
  open --> pending_customer : ASK_CUSTOMER (agent) / ask, sends RESPONDED to firstResponse (a refusal is ignored), sends PAUSE to resolution (a refusal is ignored)
  open --> on_hold : HOLD (agent) / hold
  open --> solved : SOLVE (agent) / solve, sends RESPONDED to firstResponse (a refusal is ignored), sends SOLVED to resolution (a refusal is ignored)
  open --> open : CUSTOMER_REPLY (customer)
  pending_customer --> open : CUSTOMER_REPLY (customer), sends RESUME to resolution (a refusal is ignored)
  pending_customer --> solved : SOLVE (agent) / solve, sends RESPONDED to firstResponse (a refusal is ignored), sends SOLVED to resolution (a refusal is ignored)
  on_hold --> open : RELEASE (agent)
  on_hold --> solved : SOLVE (agent) / solve, sends RESPONDED to firstResponse (a refusal is ignored), sends SOLVED to resolution (a refusal is ignored)
  on_hold --> on_hold : CUSTOMER_REPLY (customer)
  solved --> closed : AUTO_CLOSE after 7 days / close
  solved --> open : CUSTOMER_REPLY (customer), sends REOPENED to resolution (a refusal is ignored)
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

**Verdict: fits as is.** ENQUEUE chooses attempt 1 in its start effect. Claims count the user's running jobs in the transaction; user roles control cancellation, and worker reports use `sendServer` in internal mutations. Attempt guards already make repeated/late reports harmless, so this scenario does not need a receipt table.

The 1/4/16-second backoff and the thirty-second heartbeat deadline remain `at` timers. Both ordinary failures and stalls choose retry or final failure with guarded lists. A heartbeat returns the whole running state with a later deadline. Tests cover four failures, four stalls, late workers, cancellation, the per-user limit and direct sends obeying the same deadlines.

v4 removes the component call on each heartbeat, but still cancels a scheduled job, deletes a timer row, schedules another job, inserts a timer row, and writes state and history. Five heartbeats still cancel five jobs. There is no benchmark claiming a latency or throughput gain from removing the component.

Operators lose v3's ability to inspect START with a trial worker ID: v4 only inspects caller-role events. The test now proves that START is absent and checks the rejection through `sendServer`, which is no substitute for a read-only operator view. The claim endpoint still reads the oldest 50 queued jobs and claims conflict on that range. That inherited bounded scan is not a global fairness guarantee for a deep queue.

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
  running --> retrying : FAILED (server) [currentRun, retriesLeft] / backOff
  running --> failed : FAILED (server) [currentRun] / giveUp
  running --> retrying : STALLED at deadline [retriesLeft] / backOff
  running --> failed : STALLED at deadline / giveUp
  running --> cancelled : CANCEL (owner) / cancel
  retrying --> queued : RETRY_DUE at retryAt / requeue
  retrying --> cancelled : CANCEL (owner) / cancel
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

## Changes I would want in v5, ranked by recurrence

These counts mean distinct scenarios where the port or its probes encountered the issue, not a speculative feature list. Frequency comes first; the consequences and concrete change follow.

1. **Keep birth events out of row inspection, and separate their validators. Five of five.** Every scenario now shows a rejected PLACE, SUBSCRIBE, CREATE, OPEN or ENQUEUE in an existing row's inspection, tested across all five. The row endpoints also inherit start events in their role validators. Add `events.<role>.start` / `.send`, or equivalent derived validators, and omit start-only events from `inspect`. Add an internal inspection method for server events, and let guards independent of a missing payload explain refusals, notably order SHIP and job START.
2. **Provide safe transition reuse. Five of five, seven v3 groups removed.** Constant fragments keep this port readable, but applicability is still repeated: order cancellation, subscription CANCEL/RENEWED, approval's four undecided events, ticket SOLVE/replies, job CANCEL. Add a typed fragment with an explicit set of states, expanded into ordinary transitions before execution and diagram generation. Reject or explicitly resolve overlap. I do not want the old misleading group arrows back.
3. **Make history policy explicit. Five of five, all nine machines now always record.** v3 could disable or bound history; v4 has no retention or off switch, including each heartbeat, clock birth and unchanged join step. Add retention/off policy and bounded pruning, preserving any durable provider inbox independently. A rules-version tag or digest on history would also make the subscription migration auditable; that absence is inherited from v3. This port adds no speculative pruning job, so history and provider IDs remain unbounded.
4. **Restore typed link targets and payloads. Three linked scenarios; both failures reproduced in approval.** Bind `to` to the receiver's table ID and `payload` to the exact event received from this machine. A catalog-aware typed link builder could do that while keeping declarative delivery and breaking import cycles. Keep runtime validation and rollback. A `Record<string, Value>` payload and a string target find mistakes on the first live delivery instead of at build time.
5. **Protect common machine-owned fields. Two new regressions: subscription and approval.** Add a declared owned-field set outside the union, covered by the write guard and included in concurrency comparisons. That would keep plan/approver declarations single without allowing proration or reassignment to be bypassed, and would restore stale detection after a plan change. Repeating them in every union member remains the safer local alternative, but sacrifices v4's proposed simplification. Plain app fields that already existed are still plain app fields.
6. **Offer an optional provider-inbox pattern. Two scenarios, two outside workaround incidences.** Keep it separate from machine history: scoped provider ID, target and payload comparison, explicit retention and a policy for rejected deliveries. A small opt-in helper/table factory would avoid reimplementing this in every webhook endpoint without restoring v3's lossy receipt hash or coupling dedupe to pruned history. If duplicate result replay matters, make it explicit; this port only returns duplicate status.
7. **Make movable deadlines cheaper. Two scenarios: job heartbeats and approval reassignment.** For a deadline moved later, retain the current scheduled wakeup and reschedule when it observes the newer deadline. Moving earlier must still schedule promptly. This could avoid delete/insert and cancel/reschedule churn on each heartbeat. The component is gone; those local operations are not. Operation behavior is tested, latency is not measured.
8. **Add per-event guards and post-success bookkeeping. One scenario, seven watermark guards and four effect calls.** Subscription's every provider path must enforce `newer` and advance `providerEventAt`. Let the event group declare a guard and successful-step hook, both used by `sendServer` and inspection. Reusing a transition object helps only some paths; a new PAYMENT_FAILED alternative can still forget either half.
9. **Specify re-entry and exact effect results. One observed scenario each: approval and subscription.** An explicit `to` equal to the current kind no longer resets an `after` timer. Add an explicit re-entry/reset-timer option, or make this contract prominent in migration diagnostics; approval currently uses an extra deadline field. Whole-state returns close the shared partial-return hole but still admit extra fields via a spread. An exact-return helper should reject the leaking `nextRetryAt` during typecheck, while retaining the useful runtime WRONG_STATE message.
10. **Give failed timers a usable recovery view. One injected failure here; all five scenarios use timers.** `rearmTimer` is an improvement over v3's permanently stuck status, but even a transient throw now waits indefinitely for an operator. Keep one delivery if that is the policy, but add a query for failed pending timers with machine, subject, event and error, plus a safe rearm flow. If retries are offered, make them explicit and bounded rather than silently restoring v3's deterministic retry loop.

No scenario needed child creation in its start transition, different destinations for the same named link on different transitions, history states or compound states. Those remain unsupported, but I have not ranked them as things this port needed.

## New problems introduced by v4

- **Declared links are more reliable but less typed.** Wrong table IDs and missing payload fields compile. Runtime rollback prevents partial state, but turns a build-time mistake into a delivery outage. The approval probes and rollback tests demonstrate both halves.
- **Shared fields lose write protection and stale-state coverage.** Direct guarded plan/approver patches now bypass the intended business events; `expectedState` misses plan changes. Moving a field out of the union is not equivalent to protected shared state.
- **Start events leak into row APIs.** All five scenarios offer unusable birth events through inspection; sibling machines repeat start caller/event declarations even when they otherwise have no caller events.
- **The internal boundary now depends on lint.** `sendServer` and `createServer` accept an ordinary mutation ctx, bypass role checks, and can send role events as the server. v3's ctx mark is gone. This app now runs the supplied rule in its own lint configuration, because the root ignores scenarios. Internal endpoints remain the actual client security boundary; the types no longer catch the same mistake. Branded internal builder contexts would restore an earlier check.
- **History is mandatory and unbounded, while dedupe is app code.** There is more persistence policy for every app to implement. The two new webhook boundary patterns cost 20 physical LOC even though the outside workaround count falls from three to two. History pruning and inbox retention are not implemented here.
- **A failed timer needs intervention.** The subscription failure test proves one attempt, an observable failed job and successful manual rearm. It does not prove unattended recovery. Renaming/removing timer events across deployments still needs an explicit migration policy.
- **Same-kind `to` does not re-enter.** Approval needed `overdueAt` to retain v3's reassignment behavior. A mechanical port using its old `after` timer would escalate too early.
- **Dropping groups trades implicit semantics for repeated applicability.** The diagrams are clearer and constants share the transition data, but adding a new live state does not require adding CANCEL. That burden did not disappear with the group feature.

This is a fresh-schema scenario port, not a migration of a populated v3 backend. Moving `plan` and `approverId`, and replacing component timers/history with local library tables, needs a separate data/timer migration before a real deployment. No schema outside this folder was edited, and no deployment or migration was performed.

## Checks and limits

`npm run check` is this folder's own check: `tsc --noEmit -p convex`, `tsc --noEmit -p .`, Vitest, local v4 ESLint, generated-diagram freshness and the saved measurement snapshot. It passes with **60 tests in 7 files**, versus the baseline's recorded 47. The five `types.check.ts` files contain real expected errors plus intentionally compiling probes for the remaining holes.

Tests cover scenario flows and the v4 changes: multi-machine birth rollback, stock ownership at start, caller roles, child-only creation, library-delivered links, ignored-refusal history, bad-link rollback, guarded app-field bypasses, stale plan snapshots, all five birth-event inspections, sibling removal and timer rearm. The tests use convex-test and fake time with its scheduler. They are not a live-backend, external-provider or throughput benchmark.

All **nine state diagrams and three linked diagrams** above and in [docs/diagrams.md](docs/diagrams.md) are generated from the catalog through the unchanged `convex/lib/mermaid.ts`. Loading the catalog checks state ownership, common start events, links and creates. Freshness is checked; the Mermaid has not been rendered to images here.

Everything is left uncommitted inside `scenarios-a/` for the orchestrator to review. No library files or `scenarios-b/` files were edited.
