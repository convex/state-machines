# Scenarios A on v3: five real-world machines, ported

v2's five scenarios (an order with two machines on one row, a SaaS subscription with dunning and a migration, a document approval with one machine per approver, a support ticket with SLA clocks, an AI job queue), ported to the v3 library (`../convex/lib/machine.ts`) to measure how much of v2's trouble v3 removed. v2's write-up (`scenarios-a/README.md` in convex-native-v2) is the baseline: its verdicts, its workarounds and its gap list. The library is the root's, unchanged. Where v3 couldn't express something, the workaround is local to this folder and the library change it stands in for is written down.

```bash
cd scenarios-a       # no node_modules of its own: everything resolves from the root's
npm run check        # tsc on convex/ and scripts/, 47 tests, the diagrams (docs/ and this README) up to date
npm run diagrams     # rewrite docs/diagrams.md and the diagram blocks in this README
npm run codegen      # a local anonymous backend on ports 3250 and 3251
```

## Summary

v3 closed most of what bit in v2: dated timers, guarded lists, the fan-out, links that roll back their sender, `create` that couldn't start a sibling, timers that couldn't choose, and the diagrams. Workarounds outside the machines went from 16 to 3, and both shared helpers (`lib/dueAt.ts`, `lib/oneOf.ts`) are gone. Two scenarios now fit as is.

The machines themselves barely shrank. Once v3's terser declarations are set aside, the order's machine files are the same size, and the subscription's and the ticket's are slightly bigger. What v3 deleted was mostly the code around the machines. It also brings new problems, and the worst two are quiet: a shared effect's type accepts data that fails at runtime, and a declared link that the effect never sends goes unnoticed.

### Before and after

Code lines are non-blank and non-comment. Machine files are each scenario's `states.ts` and its machine modules; endpoints and helpers are the rest of its folder. "Like for like" takes out the v2 declarations v3's API doesn't have at all (effects declared with `returns` and `description`, guard objects, display names, descriptions and revs), which would shrink any machine.

| | Scenario | Machine files | Like for like | Endpoints and helpers | Scenario total | Workarounds outside the machine | Verdict, v2 → v3 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | E-commerce order | 235 → 209 | 209 → 209 | 106 → 102 | 341 → 311 | 3 → 1 | Fits with a pattern → fits with a pattern |
| 2 | SaaS subscription | 236 → 217 | 214 → 217 | 95 → 80 | 331 → 297 | 4 → 1 | Fits with a pattern, except the dated timers → fits with a pattern |
| 3 | Document approval | 231 → 195 | 211 → 195 | 70 → 56 | 301 → 251 | 2 → 0 | Fits with a pattern, except the fan-out → fits as is |
| 4 | Support ticket | 198 → 180 | 175 → 180 | 59 → 52 | 257 → 232 | 3 → 1 | Fits with a pattern, strained → fits with a pattern |
| 5 | AI generation jobs | 163 → 137 | 151 → 137 | 73 → 60 | 236 → 197 | 4 → 0 | Fits with a pattern, except the growing backoff → fits as is |
| | Shared: `lib/`, `timers.ts`, the builders, the schema | | | | 194 → 102 | `lib/dueAt.ts` (58 lines) and `lib/oneOf.ts` gone | |
| | All | 1,063 → 938 | 960 → 938 | 403 → 350 | 1,660 → 1,390 | 16 → 3 | |

Of the 270 lines saved, about half is v3's terser API (the declarations above, and builders that need no list of machines) and half is workarounds gone: the shared helpers, the endpoints' follow-ups, and the extra states, events and guards. Like for like, the machine files shrank 2%.

Workarounds outside the machine count local helpers, endpoint follow-ups and hand-written types that exist only because of a library gap; a shared helper counts once in each scenario that used it. Inside the machines, v3 also removed 3 extra states (`stalled` and two `not_started`), 3 extra events (RECOVER, and START in both clocks), 2 guards (`roundOpen`, `roundOver`), 6 absorbing transitions, 2 per-state stay-puts and 5 placeholder timer durations. It added 3 effects that exist only to send a link.

Tests: 39 → 47 (each scenario's v2 tests, adapted, plus pins for what v3 closed and the problems it brings). Compile-time probes: 5 files, each `@ts-expect-error` a real error.

### v2's gaps

| v2 rank | Gap | Now | Here |
| --- | --- | --- | --- |
| 1 | A timer's due time can't come from the state | **Closed.** `timers: { RETRY_DUE: { at: "nextRetryAt" } }`; staying put with a new value moves it | 7 timers in 3 scenarios (v2's 5 dated states, grace, the heartbeat); `lib/dueAt.ts` and every `align` gone |
| 2 | A list of transitions doesn't type-check | **Closed.** A mistake is reported on the item that has it | 4 lists; `lib/oneOf.ts` gone |
| 3 | The diagrams misdraw | **Closed.** "RETRY_DUE at nextRetryAt", "after 14 days", a state in two groups drawn once, no absorbing loops | Two nits left (below) |
| 4 | Links name one row, carry no payload, all or nothing | **Closed.** Fan-out to a list of IDs, a typed payload, and a refusal is returned while the sender stands | The approval's fan-out and REJECTED's reason; the ticket's clocks |
| 5 | `create` can only insert | **Half closed.** It starts every machine on the row in any start state, with data, and arms their timers; no revs. Still no effect or links, and only the calling machine's start state is type-checked | The order's stock and the ticket's clock data stay with the caller |
| 6 | Nothing is shared by every state | **Open.** `plan` in 7 members (10 of 12 effects copy it, as in v2), `approverId` in 5 | Subscription, approval |
| 7 | A timer has one target and no guard | **Closed.** A timer is an event, handled by `on` like any other, guarded lists included | The job's `stalled`, RECOVER and follow-up gone |
| 8 | No guard for a whole event or machine | **Open.** `newer` on 5 transitions; nothing flags a sixth | Subscription |
| 9 | A version's manifest is stored only by `create` | **Gone with the feature.** v3 stores no versions or manifests, so a history row can't be read against the rules of its time | Subscription (test) |
| 10 | Groups can't stay put; final states can't absorb | **Closed.** A group stays put, and nothing has to absorb, since a refusal doesn't roll back | The ticket |
| 11 | The messages | **Partly.** A missing state is still one error of 1,378 characters with "Property 'grace' is missing" inside; v2's misleading timer message is gone; a wrong effect is reported on the effect, naming the missing fields | The migration (scenario 2) |

### Library changes still wanted, ranked

1. **Type a shared effect by its strictest use** (new). `renew` stays put in `active` and enters `active` from the `owing` group, so its return type is the union of a partial and the whole: a partial, or nothing at all, compiles for the entry too, and the step fails at runtime on "Validator error: Expected one of object, object, object, ...", which names neither the effect nor `plan`. A group transition into a state plus that state's own stay-put on the same event is a common shape. Wanted: the intersection of the uses' returns (an effect that ever enters a state returns all of its data), and a runtime check that names the effect, the state and the fields.
2. **Make a declared link a send, not a permission** (new). `sends: "fulfillment.ORDER_CANCELLED"` only allows the effect to call `send`. If the effect doesn't, nothing is sent and nothing says so, while the manifest, the diagram and `checkLinks` all show the link (`order.test.ts`). It also makes every link two pieces of code, and three of the ticket's effects exist only to send one. Wanted: links with a fixed payload declared in full on the transition (`sends: { "firstResponse.RESPONDED": "_id" }`), sent by the library, keeping the effect's `send` for payloads and fan-out; and in tests, a step that sent fewer links than it declares flagged unless the declaration says it's optional.
3. **An effect on `create`** (v2's gap 5, the half that's left). The order takes its stock in the endpoint, while four effects give it back; the ticket's clocks get their due times from a helper the creator has to call. Wanted: a start effect (`initial: { kind, effect }`), with `creates` and `sends`, run inside `create`'s transaction.
4. **Record a refusal whatever the receiver keeps** (new). A refusal is recorded only in the receiver's history, so a receiver with none (the ticket's clocks, the approvals) leaves no trace beyond the sender's `sent` list, which endpoints rarely keep. Wanted: the sender's history row records its links' outcomes.
5. **Machine-owned data in every state** (v2's gap 6, unchanged). Wanted: fields outside the union, written only by steps and covered by the write guard, that effects don't repeat.
6. **A guard for a whole event** (v2's gap 8, unchanged). Wanted: `events: { server: { RENEWED: { fields, guard: "newer" } } }`, or a machine-wide guard, so a new webhook transition can't forget it.
7. **Let `inspect` decide without a payload when no guard reads it** (new, a regression). SHIP and START have payloads, so `inspect` answers `needs_input` instead of "the payment hasn't been captured" or "3 of this user's jobs are already running". v2 knew which guards read the payload (`needsPayload`). Wanted: that flag back, or a guard list that says which guards read the event.
8. **Check every machine's start state in `create`'s type** (new, minor). Only the calling machine's field is narrowed; a sibling in a non-start state compiles and throws NOT_A_START.
9. **Strip or name fields an effect carries into another state** (new). The library owns `kind`, so spreading the old state is fine when staying put. Into another state, the spread carries fields the target doesn't have, the types don't see them (spreads skip excess-property checks), and a timer's step then fails five times and sticks (`subscription.test.ts`).
10. **Shorter messages** (v2's gap 11). A missing state's error is 1,378 characters.
11. **Cheaper moving timers** (new). Each heartbeat cancels a job, schedules one, and runs a component mutation that deletes and inserts a timers row, on top of the row write: one component write pair more than v2. Wanted: an `at` timer that only moves later is checked when it fires and rescheduled then, so a heartbeat is one field write.
12. **Small things.** A validator for server events alone (`serverEvents` includes the public ones, so the provider endpoints write theirs by hand or accept CANCEL from the provider); `mermaid.ts` writes "creates a approval"; and a state's own transition that overrides its group's is drawn next to it, with nothing to say which wins.

### New problems in v3

- **The types promise more than they check.** The shared-effect hole (change 1) and the spread (change 9) both compile, then fail at runtime on a schema validator message that points at nothing. In a timer's step, they fail five times and stick.
- **Links are quiet now, in both directions.** v2's links threw, which made the ticket's clocks total by hand but meant a mismatch failed loudly. v3's refusal is right for the fan-out and the finished clocks, but a mismatch nobody intended is just as quiet: a status in a `sent` list, and a history row only if the receiver keeps one. A declared link the effect forgets is quieter still: nothing at all.
- **Every link is written twice**, as a `sends` string and as a `send` call. The string is checked for its shape only (`checkLinks` checks it against the target), and the call is typed, so they can disagree in the one direction nothing checks.
- **The history no longer says which rules made a step.** v2's version and stored manifests had a bug (gap 9); v3 removed them, so the history can't be read against the rules of its time after a deploy changes them.
- **Renaming a timer's event strands its rows** (follows from the code; not tested). A pending timer fires its event by name. After a deploy renames it, the state no longer takes that event, so the delivery is refused: no step, no new timer, and a history row only if the machine keeps history.
- **Linked machines import each other.** A typed `send` takes the target machine, so payment and fulfillment, review and approval import each other. Sends run in effects, so it works, but a constant both modules use at load time sits in its temporal dead zone: `MAX_APPROVERS` moved to `approval/states.ts`.
- **The root's lint reaches this folder now and protects nothing in it.** v3's `eslint.config.js` no longer ignores `scenarios-*/`, so the root's `eslint .` lints this app, and it passes, but its `ownership.json` describes only Let's Build It: a direct write to `orders.fulfillmentState` and an optional field next to `paymentState` both pass (tried with `eslint --stdin`). The compile-time and runtime write guards still catch the write.

What got better that the gap list doesn't show: server events. The job's worker reports and the providers' webhooks can only be sent from an `internalMutation`, so v2's first draft of the job queue (public worker endpoints, where anyone could finish a job by guessing `attempt: 1`) is now refused by the machine (SERVER_EVENT), not just avoided by the endpoint. Guards read who's asking from `ctx.auth` instead of an `actor` option any caller could fill in. Effects and endpoints share one ctx type. A timer whose step throws is retried and then shown as stuck by `inspect`.

### Checks

`npm run check`, after the last change: `tsc --noEmit` clean on `convex/` and on `scripts/`; 47 tests in 7 files pass (order 11, subscription 13, approval 6, ticket 7, jobs 8, links 1, write guard 1); `docs/diagrams.md` and this README's diagrams are up to date and `checkLinks` finds no problems across the nine machines; every `@ts-expect-error` in the five `types.check.ts` files is a real error. `npm run codegen` pushed every function, the schema, its 11 indexes and the machineStore component to a local anonymous backend on ports 3250 and 3251, and its `_generated/` (the app's and the component's) is byte for byte the hand-made one. The root's `npx eslint scenarios-a` passes, for the reason above. The Mermaid wasn't rendered here.

---

## 1. E-commerce order

**The story.** A customer orders; stock is taken at checkout, and the card is authorised. For 30 minutes the customer can cancel for free; then the money is captured. The warehouse packs once that window has closed and ships once the money is in. An unpaid order gives its stock back after 30 minutes, a declined capture voids the order, and a return restocks and refunds.

**The shape** (`order/states.ts`, `order/payment.ts`, `order/fulfillment.ts`, abridged):

```ts
// orders: { customerId, lines, total, paymentState, fulfillmentState }: no revs, no timers
export const paymentState = v.union(
  v.object({ kind: v.literal("awaiting") }),
  v.object({ kind: v.literal("authorised"), authorisationId: v.string() }),
  // capturing, captured, refunding, refunded, voided
);

// payment
events: {
  public: { CANCEL: {} },
  server: { AUTHORISED: { authorisationId: v.string() }, CAPTURED: { chargeId: v.string() }, CAPTURE_FAILED: { reason: v.string() }, REFUNDED: {} },
  fulfillment: { RETURNED: {} },
},
awaiting: {
  timers: { NEVER_PAID: { after: WINDOW_MS } },
  on: { AUTHORISED: { to: "authorised", effect: "hold" },
        NEVER_PAID: { to: "voided", effect: "expireUnpaid", sends: "fulfillment.ORDER_CANCELLED" } },
},
authorised: { timers: { WINDOW_CLOSED: { after: WINDOW_MS } }, on: { WINDOW_CLOSED: { to: "capturing", effect: "requestCapture" } } },
// the effect sends the link it declares
expireUnpaid: async (ctx, { id, row, send }) => {
  await releaseStock(ctx, row.lines);
  send(fulfillment, id, { type: "ORDER_CANCELLED" });
  return { reason: "unpaid", voidedAt: Date.now() };
},
```

**The diagrams:**

<!-- diagram:payment -->
```mermaid
stateDiagram-v2
  direction LR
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
  state cancellable {
    state "Awaiting payment" as awaiting
    state "Authorised" as authorised
    authorised : authorisationId
  }
  note right of cancellable : Free to cancel
  [*] --> awaiting
  cancellable --> voided : CANCEL / cancelFree, sends ORDER_CANCELLED to fulfillment
  awaiting --> authorised : AUTHORISED (server) / hold
  awaiting --> voided : NEVER_PAID after 30 minutes / expireUnpaid, sends ORDER_CANCELLED to fulfillment
  authorised --> capturing : WINDOW_CLOSED after 30 minutes / requestCapture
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
  state "Shipped" as shipped
  shipped : carrier, trackingNumber, shippedAt
  state "Delivered" as delivered
  delivered : trackingNumber, deliveredAt
  state "Returned" as returned
  returned : trackingNumber, returnedAt
  state "Cancelled" as cancelled
  cancelled : cancelledAt
  state notShipped {
    state "Unfulfilled" as unfulfilled
    state "Packed" as packed
    packed : packedAt
  }
  note right of notShipped : Not shipped
  [*] --> unfulfilled
  notShipped --> cancelled : ORDER_CANCELLED from payment / cancel
  unfulfilled --> packed : PACK [windowClosed] / pack
  packed --> shipped : SHIP [paymentCaptured] / ship
  shipped --> delivered : DELIVERED / deliver
  delivered --> returned : RETURN_RECEIVED / receiveReturn, sends RETURNED to payment
  returned --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern, as in v2.** Two machines on one row is v3's own shape now (`<name>State`), not a pattern: `create` starts both, and each steps on its own field. The provider's calls are requesting states (`capturing`, `refunding`), which a step that's a mutation needs. The one pattern left is the stock: `create` has no effect, so `placeOrder` takes the stock before the machines exist, and four effects put it back.

**Workarounds removed.**
- `fulfilmentRev: 0` in `create`, which v2's types asked for and its runtime overwrote. No revs.
- The hand-typed `StockCtx` in `stock.ts`. Endpoints and effects share `MutationCtx`, so the stock helpers take it.

**Remaining.** The stock taken in `placeOrder` before `create` (change 3). Stock contention is unchanged: every checkout, cancel and return of a product reads and writes its one row (app data; the last T-shirt still sells once, tested).

**New problems seen here.**
- A link that `expireUnpaid` declares but doesn't send: the order is voided, the fulfillment stays `unfulfilled` on the warehouse's list, and the manifest still shows the link (tested).
- `inspect` answers SHIP with `needs_input`; with a made-up payload it gives the guard's reason (tested).
- `payment.create` type-checks the payment's start state, not the fulfillment's (probe).

Not new: the provider's endpoint takes `payment.serverEvents`, which includes the customer's CANCEL, as v2's took every event (change 12).

---

## 2. SaaS subscription

**The story.** A customer subscribes and gets 14 days free. Then they're billed every 30 days by a payment provider whose webhooks report renewals and failures, possibly twice and out of order. A failed payment starts dunning: the invoice is retried 1, 3 and 7 days after the failure, and when the last retry fails, the customer gets 3 days' grace before the subscription is canceled. Customers can change plan mid-cycle (prorated), pause until a date, resume early, and cancel. `grace` was added after the rest, as a migration.

**The shape** (`subscription/states.ts`, `subscription/subscription.ts`, abridged):

```ts
// subscriptions: { accountId, state, providerEventAt }
past_due: {
  timers: { RETRY_DUE: { at: "nextRetryAt" } },        // days 1, 3 and 7, from the state's data
  on: { RETRY_DUE: { to: "charging", effect: "retryCharge" } },
},
charging: { on: { PAYMENT_FAILED: [                       // a plain list type-checks
  { to: "past_due", guard: ["newer", "retriesLeft"], effect: "nextRetry" },
  { to: "grace", guard: "newer", effect: "startGrace" },
] } },
grace: { timers: { GRACE_OVER: { at: "endsAt" } }, on: { GRACE_OVER: { to: "canceled", effect: "cancelUnpaid" } } },
paused: { timers: { RESUME_DUE: { at: "resumeAt" } }, on: { RESUME_DUE: { to: "active", effect: "resume" }, RESUME: { to: "active", effect: "resume" } } },
// staying put: only what changes
prorate: async (ctx, { id, state, event }) => { /* records the adjustment */ return { plan: event.plan }; },
```

**The diagram:**

<!-- diagram:subscription -->
```mermaid
stateDiagram-v2
  direction LR
  state "Canceled" as canceled
  canceled : plan, canceledAt, reason
  state live {
    state "Trialing" as trialing
    trialing : plan
    state "Active" as active
    active : plan, periodStart, periodEnd
    state "Past due" as past_due
    past_due : plan, invoiceId, failedAt, retries, nextRetryAt
    state "Retrying the charge" as charging
    charging : plan, invoiceId, failedAt, retries
    state "Grace period" as grace
    grace : plan, invoiceId, endsAt
    state "Paused" as paused
    paused : plan, resumeAt
  }
  note right of live : Live
  [*] --> trialing
  live --> canceled : CANCEL / cancelRequested
  past_due --> active : RENEWED (server) [newer] / renew (Owing)
  charging --> active : RENEWED (server) [newer] / renew (Owing)
  grace --> active : RENEWED (server) [newer] / renew (Owing)
  trialing --> active : TRIAL_OVER after 14 days / startPeriod
  trialing --> trialing : CHANGE_PLAN [otherPlan] / switchTrialPlan
  active --> active : RENEWED (server) [newer] / renew
  active --> past_due : PAYMENT_FAILED (server) [newer] / startDunning
  active --> active : CHANGE_PLAN [otherPlan] / prorate
  active --> paused : PAUSE [futureDate] / pause
  past_due --> charging : RETRY_DUE at nextRetryAt / retryCharge
  charging --> past_due : PAYMENT_FAILED (server) [newer, retriesLeft] / nextRetry
  charging --> grace : PAYMENT_FAILED (server) [newer] / startGrace
  grace --> canceled : GRACE_OVER at endsAt / cancelUnpaid
  paused --> active : RESUME_DUE at resumeAt / resume
  paused --> active : RESUME / resume
  canceled --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern, an ordering guard on every webhook transition.** v2's "except the dated timers" is gone: retries on days 1, 3 and 7, a pause until a date and the grace period are each a timer at a field of the state's data, the diagram says so, and any code that sends gets them right (tested with a bare `send`). What's left is v2's pattern: `newer` on all 5 transitions a webhook drives, and the endpoint noting `providerEventAt` after each step.

**Workarounds removed.**
- `lib/dueAt.ts`, its registration for `past_due` and `paused`, the endpoints' `step()` wrapper that aligned the timer after every send, and the align in `timers.ts`.
- The placeholder durations on `past_due` (a day) and `paused` (30 days), which v2's diagram showed as the real thing.
- `lib/oneOf.ts` for `charging`'s two alternatives.

**Remaining.** `noteProviderEvent` in the webhook endpoint (changes 5 and 6); `newer` on 5 transitions; `plan` in 7 members, copied by 10 of 12 effects (the two that stay put return only `{ plan }`); the provider's two events written as a validator by hand.

**The webhooks.** As in v2: the provider's event ID is the step's `requestId`, so a redelivery returns the first result and a reused ID throws REQUEST_ID_REUSED; an older event is refused by `newer` (both tested). v2's limits stand: a refused stale event isn't a receipt, `keep: 200` bounds the receipts, and timestamps can tie.

**The migration, again: adding `grace` on v3.** Re-run step by step on this code (the states and machine without `grace`, then each step, with `tsc`):

1. Add the member to the union. Two errors: on `states`, 1,378 characters with "Property 'grace' is missing" in the middle (v2: about 1,300); and `hasAccess`, the record over every state, says `grace` is missing (560 characters, clear).
2. Add `grace: { label: "Grace period" }`. It compiles. v2's misleading "`${string} isn't a transition option`" is gone, because a timer no longer needs a field in the schema.
3. Point the last failed retry at `grace`, keeping the old effect. One error, on the effect itself: its `{ plan, canceledAt, reason }` is missing `invoiceId` and `endsAt` (438 characters). v2 reported it on the whole `oneOf` list.
4. A new effect, `startGrace`, and `cancelUnpaid` on `grace`'s timer at `endsAt`. It compiles.
5. **Still not flagged:** putting `grace` in the `live` group (CANCEL) and the `owing` group (RENEWED). Without them it compiles, and a customer who pays during grace is refused, then canceled 3 days later. A test covers it.

In flight: a row in `charging` on its last retry goes to `grace` when the answer comes; rows in `past_due` keep their pending timers in the component. There's no version hash any more, so nothing like v2's unstored manifest.

**New problems seen here.**
- `renew` is shared by `active`'s stay-put and `owing`'s entry, so a partial or empty `renew` compiles; the partial fails at runtime on the schema's validator (probe and test; change 1).
- `retryCharge` written as `({ ...state })` compiles and carries `nextRetryAt` into `charging`. The RETRY_DUE timer's step throws, is retried 5 times, and `inspect` shows it stuck with the validator's message (test; change 9).
- A row from before a deploy: its steps are recorded with no version, so nothing says which rules made them (test).

---

## 3. Document approval

**The story.** An owner submits a document to N approvers. Each has 48 hours before their approval escalates to the owner. The document is approved when everyone approves, and rejected as soon as anyone rejects, which ends the round for the others. Only the listed approvers can decide, and the owner or an admin can reassign an approval. A rejected document can be changed and submitted again, as a new round.

**The shape** (`approval/review.ts`, `approval/approval.ts`, abridged):

```ts
// review, on documents.state
events: {
  public: { SUBMIT: { approvers: v.array(v.string()) } },
  approval: { APPROVED: {}, REJECTED: { approverId: v.string(), reason: v.string() } },   // a typed payload
},
in_review: { on: {
  APPROVED: [{ to: "approved", guard: "allApproved", effect: "approve" }, { label: "Others still to decide" }],
  REJECTED: { to: "rejected", effect: "reject", sends: "approval.ROUND_CLOSED" },
} },
reject: async (ctx, { id, state, event, send }) => {
  const others = (await roundOf(ctx, id, state.round)).filter((item) => item.state.approverId !== event.approverId);
  send(approval, others.map((item) => item._id), { type: "ROUND_CLOSED" });   // fan-out: decided ones refuse
  return { round: state.round, rejectedBy: event.approverId, reason: event.reason, rejectedAt: Date.now() };
},
// approval, on approvals.state: ROUND_CLOSED comes only from the review's link
events: { public: { APPROVE: {}, REJECT: { reason: v.string() }, REASSIGN: { approverId: v.string() } }, review: { ROUND_CLOSED: {} } },
isApprover: async (ctx, { state }) => (await identityOf(ctx))?.id === state.approverId,   // ctx.auth, no actor
```

**The diagrams:**

<!-- diagram:review -->
```mermaid
stateDiagram-v2
  direction LR
  state "In review" as in_review
  in_review : round, submittedAt
  state "Approved" as approved
  approved : round, approvedAt
  state editable {
    state "Draft" as draft
    state "Rejected" as rejected
    rejected : round, rejectedBy, reason, rejectedAt
  }
  note right of editable : Can be submitted
  [*] --> draft
  editable --> in_review : SUBMIT [isOwner, hasApprovers] / submit, creates a approval
  in_review --> approved : APPROVED from approval [allApproved] / approve
  in_review --> in_review : APPROVED from approval
  in_review --> rejected : REJECTED from approval / reject, sends ROUND_CLOSED to approval
  approved --> [*]
```
<!-- /diagram -->

<!-- diagram:approval -->
```mermaid
stateDiagram-v2
  direction LR
  state "Approved" as approved
  approved : approverId, decidedAt
  state "Rejected" as rejected
  rejected : approverId, reason, decidedAt
  state "Not needed" as cancelled
  cancelled : approverId, cancelledAt
  state undecided {
    state "Pending" as pending
    pending : approverId
    state "Escalated" as escalated
    escalated : approverId, escalatedAt
  }
  note right of undecided : Waiting for a decision
  [*] --> pending
  undecided --> approved : APPROVE [isApprover] / approve, sends APPROVED to review
  undecided --> rejected : REJECT [isApprover] / reject, sends REJECTED to review
  undecided --> pending : REASSIGN [canReassign, notOnRound] / reassign
  undecided --> cancelled : ROUND_CLOSED from review / close
  pending --> escalated : OVERDUE after 2 days / escalate
  approved --> [*]
  rejected --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

**Verdict: fits as is.** Each approver has their own row, timer and rules, the join is a guard over the children in the last child's transaction, and the end of a round is the review's own fan-out: one step moves the rejecting approval, the document and every other approval of the round, and the ones that decided already refuse it while the rejection stands (tested). No endpoint finishes a step any more.

**Workarounds removed.**
- The `decide` endpoint's fan-out after a rejection, which any other code that rejects had to repeat.
- ROUND_CLOSED as a caller event, and its `roundOver` guard. It's an event from `review` now: no caller can send it, at compile time or at runtime (INVALID_EVENT).
- The `roundOpen` guard on APPROVE and REJECT, which read the document on every decision as a backstop for an endpoint that forgot the fan-out. The fan-out is the machine's, so nothing forgets it.
- Reading the reason off the sender's row after normalising `sender.id`. REJECTED carries `{ approverId, reason }`.
- `lib/oneOf.ts` for APPROVED's two alternatives.

**Remaining.** Nothing outside the machine. Inside: `approverId` in all 5 members (change 5); "Others still to decide" is still a step, so the history is N in_review-to-in_review rows (tested); `round` is app data the join counts by; and `approval.create` outside a step isn't checked against any `creates`, so any mutation can add an approver to a round (probe).

**New problems seen here.**
- The approvals keep no history, so the fan-out's refusals are recorded nowhere but the rejecting step's `sent` list (change 4).
- `review` and `approval` import each other for their typed links, so `MAX_APPROVERS`, read by `review`'s guard message at load time, moved to `states.ts`.

---

## 4. Support ticket

**The story.** A customer opens a ticket, normal or urgent. The first public reply is due in 8 hours, or 1 for urgent; the resolution in 3 days, or 4 hours. The resolution clock stops while the agent waits on the customer, and starts again with what was left. A solved ticket closes itself after 7 days unless the customer replies, which reopens it and restarts the resolution clock with its remaining time.

**The shape** (`ticket/states.ts`, `ticket/ticket.ts`, `ticket/tickets.ts`, abridged):

```ts
// tickets: { customerId, subject, priority, lifecycleState, firstResponseState, resolutionState }
export const resolutionState = v.union(
  v.object({ kind: v.literal("running"), dueAt: v.number() }),   // no not_started: create starts it running
  v.object({ kind: v.literal("paused"), remainingMs: v.number() }),
  v.object({ kind: v.literal("breached"), breachedAt: v.number() }),
  v.object({ kind: v.literal("met"), remainingMs: v.number() }),
);
// the endpoint: one create starts all three machines and arms both clocks
await lifecycle.create(ctx, { customerId, subject, priority, lifecycleState: { kind: "open" }, ...clocksFor(priority) });
// the clock: due at its data; breached is plain final
running: {
  timers: { MISSED: { at: "dueAt" } },
  on: { PAUSE: { to: "paused", effect: "pause" }, SOLVED: { to: "met", effect: "meet" }, MISSED: { to: "breached", effect: "breach" } },
},
breached: { label: "Breached" },
// the lifecycle: a group stays put, and a state's own transition wins
unsolved: { states: ["open", "pending_customer", "on_hold"],
  on: { SOLVE: { to: "solved", effect: "solve", sends: ["firstResponse.RESPONDED", "resolution.SOLVED"] },
        CUSTOMER_REPLY: { label: "Customer adds a reply" } } },
```

**The diagrams:**

<!-- diagram:links:lifecycle -->
```mermaid
flowchart TB
  subgraph lifecycle["lifecycle machine, on tickets.lifecycleState"]
    direction LR
    lifecycle_start(( )) --> lifecycle_open
    lifecycle_solved["Solved"]
    lifecycle_closed(["Closed"])
    subgraph lifecycle_unsolved["Unsolved"]
      lifecycle_open["Open"]
      lifecycle_pending_customer["Waiting on the customer"]
      lifecycle_on_hold["On hold"]
    end
    lifecycle_unsolved --> lifecycle_solved
    lifecycle_open --> lifecycle_pending_customer
    lifecycle_open --> lifecycle_on_hold
    lifecycle_pending_customer --> lifecycle_open
    lifecycle_on_hold --> lifecycle_open
    lifecycle_solved --> lifecycle_closed
    lifecycle_solved --> lifecycle_open
  end
  subgraph firstResponse["firstResponse machine, on tickets.firstResponseState"]
    direction LR
    firstResponse_start(( )) --> firstResponse_due
    firstResponse_due["Due"]
    firstResponse_met(["Met"])
    firstResponse_breached(["Breached"])
    firstResponse_due --> firstResponse_met
    firstResponse_due --> firstResponse_breached
  end
  subgraph resolution["resolution machine, on tickets.resolutionState"]
    direction LR
    resolution_start(( )) --> resolution_running
    resolution_running["Running"]
    resolution_paused["Paused"]
    resolution_breached(["Breached"])
    resolution_met["Met"]
    resolution_running --> resolution_paused
    resolution_running --> resolution_met
    resolution_running --> resolution_breached
    resolution_paused --> resolution_running
    resolution_paused --> resolution_met
    resolution_met --> resolution_running
  end
  lifecycle_solved -.->|sends RESPONDED| firstResponse
  lifecycle_solved -.->|sends SOLVED| resolution
  lifecycle_open -.->|sends RESPONDED| firstResponse
  lifecycle_pending_customer -.->|sends RESPONDED| firstResponse
  lifecycle_pending_customer -.->|sends PAUSE| resolution
  lifecycle_open -.->|sends RESUME| resolution
  lifecycle_open -.->|sends REOPENED| resolution
```
<!-- /diagram -->

<!-- diagram:lifecycle -->
```mermaid
stateDiagram-v2
  direction LR
  state "Solved" as solved
  solved : solvedAt
  state "Closed" as closed
  closed : closedAt
  state unsolved {
    state "Open" as open
    state "Waiting on the customer" as pending_customer
    pending_customer : askedAt
    state "On hold" as on_hold
    on_hold : reason
  }
  note right of unsolved : Unsolved
  [*] --> open
  unsolved --> solved : SOLVE / solve, sends RESPONDED to firstResponse, sends SOLVED to resolution
  unsolved --> unsolved : CUSTOMER_REPLY
  open --> open : AGENT_REPLY / reply, sends RESPONDED to firstResponse
  open --> pending_customer : ASK_CUSTOMER / ask, sends RESPONDED to firstResponse, sends PAUSE to resolution
  open --> on_hold : HOLD / hold
  pending_customer --> open : CUSTOMER_REPLY / answered, sends RESUME to resolution
  on_hold --> open : RELEASE
  solved --> closed : AUTO_CLOSE after 7 days / close
  solved --> open : CUSTOMER_REPLY / reopen, sends REOPENED to resolution
  closed --> [*]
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
  [*] --> running
  running --> paused : PAUSE from lifecycle / pause
  running --> met : SOLVED from lifecycle / meet
  running --> breached : MISSED at dueAt / breach
  paused --> running : RESUME from lifecycle / resume
  paused --> met : SOLVED from lifecycle / meet
  met --> running : REOPENED from lifecycle / resume
  breached --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern, a machine per clock, and no longer strained.** The clocks are machines because they're parallel regions with states of their own (met, paused, breached), not because a state can hold only one timer: v3 allows several, but the clocks' states don't follow the lifecycle's. Everything v2 bent to make them work is gone. The pattern left is small: `create` has no effect, so the clocks' start data comes from `clocksFor(priority)`, which the creator calls.

**Workarounds removed.**
- Both `not_started` states, the START events and effects, and the `open` endpoint's two START sends after `create`. `create` starts the clocks running, with their due times, and arms their timers. A ticket can't be created without them (probe), and v2's ticket whose every reply threw can't happen.
- `lib/dueAt.ts`'s registrations for `due` and `running`, the endpoints' `step()` wrapper, and the placeholder durations (3 days for an urgent ticket too, in v2's diagram).
- Six absorbing self-transitions. A finished clock refuses the lifecycle's news and the lifecycle's step stands, so `met` and `breached` are final where nothing reopens them (tested: a breached clock through a pause, a reply and the solve).
- The explicit CUSTOMER_REPLY stay-puts in `open` and `on_hold`. One group transition stays put, and `pending_customer`'s own wins.

**Remaining.** `clocksFor` (change 3): a new endpoint, a seed or an import that creates tickets must call it or work out the due times itself, and the types only ask for some `dueAt`, not the right one. Changing the priority after opening still moves nothing (probe).

**New problems seen here.**
- Three effects, `reply`, `answered` and `reopen`, exist only to send a link: a transition that declares links needs an effect (change 2).
- Every agent reply after the first is a refusal from `firstResponse`, and the clocks keep no history, so it's recorded nowhere (tested; change 4).
- `lifecycle.create` type-checks the lifecycle's start state, not the clocks': a clock in `met` compiles and throws NOT_A_START (probe and test).
- The diagram draws `unsolved`'s CUSTOMER_REPLY stay-put next to `pending_customer`'s own, which wins, with nothing to say so.

---

## 5. AI generation job queue

**The story.** A user enqueues prompts, as many as they like. A worker (a Convex action calling the model) claims the oldest queued job whose user has fewer than 3 running, sends heartbeats while it works, and reports success or failure. A failure retries after 1, 4 and 16 seconds, and the fourth failure is final. A worker that sends no heartbeat for 30 seconds loses the job, which is retried as if it had failed. The user can cancel a job until it finishes.

**The shape** (`job/states.ts`, `job/job.ts`, abridged):

```ts
// jobs: { userId, prompt, state }: no stalled state
events: {
  public: { CANCEL: {} },
  server: { START: { workerId: v.string() }, HEARTBEAT: { attempt: v.number() }, SUCCEEDED: { attempt, output }, FAILED: { attempt, error } },
},
running: {
  timers: { STALLED: { at: "deadline" } },
  on: {
    HEARTBEAT: { guard: "currentRun", effect: "beat" },                 // stays; moves the deadline, and the timer
    FAILED: [{ to: "retrying", guard: ["currentRun", "retriesLeft"], effect: "backOff" }, { to: "failed", guard: "currentRun", effect: "giveUp" }],
    STALLED: [{ to: "retrying", guard: "retriesLeft", effect: "backOff" }, { to: "failed", effect: "giveUp" }],   // the timer chooses
  },
},
retrying: { timers: { RETRY_DUE: { at: "retryAt" } }, on: { RETRY_DUE: { to: "queued", effect: "requeue" } } },
beat: async () => ({ deadline: Date.now() + HEARTBEAT_TIMEOUT_MS }),
```

**The diagram:**

<!-- diagram:job -->
```mermaid
stateDiagram-v2
  direction LR
  state "Succeeded" as succeeded
  succeeded : attempt, output, finishedAt
  state "Failed" as failed
  failed : attempts, error, failedAt
  state "Cancelled" as cancelled
  cancelled : cancelledAt
  state live {
    state "Queued" as queued
    queued : attempt
    state "Running" as running
    running : attempt, workerId, startedAt, deadline
    state "Backing off" as retrying
    retrying : attempt, lastError, retryAt
  }
  note right of live : Not finished
  [*] --> queued
  live --> cancelled : CANCEL [isOwner] / cancel
  queued --> running : START (server) [underLimit] / start
  running --> running : HEARTBEAT (server) [currentRun] / beat
  running --> succeeded : SUCCEEDED (server) [currentRun] / succeed
  running --> retrying : FAILED (server) [currentRun, retriesLeft] / backOff
  running --> failed : FAILED (server) [currentRun] / giveUp
  running --> retrying : STALLED at deadline [retriesLeft] / backOff
  running --> failed : STALLED at deadline / giveUp
  retrying --> queued : RETRY_DUE at retryAt / requeue
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

**Verdict: fits as is.** The concurrency limit was already the best fit in v2 and still is: a guard counting the user's running rows, in the claim's transaction. Everything v2 strained on is a plain feature now: the backoff is a timer at `retryAt`, the heartbeat timeout is a timer at `deadline` that each heartbeat moves by staying put, and when it fires it chooses between retrying and giving up like any event (tested through four stalls). The worker's reports are server events, so the machine refuses them from a public mutation (tested).

**Workarounds removed.**
- `stalled`, RECOVER, the `stall` effect that scheduled it, and the `recover` endpoint: the extra state, event and hop after a timeout. RECOVER was a caller event any code could send.
- `lib/dueAt.ts`'s registration for `retrying`, the endpoints' `step()` wrapper, and the placeholder 1-second backoff. v2's test of a direct send backing off 2.5 seconds early now shows it backing off the full 4 seconds.
- The heartbeat's re-entry of `running`, whose effect copied the state's data to re-enter it. `beat` returns only the new deadline.
- `lib/oneOf.ts` for FAILED's and RECOVER's alternatives.

**Remaining.** Nothing outside the machine. Claims still conflict with each other on the `queued` range, so one claim at a time however many workers (app design, as in v2).

**New problems seen here.**
- A heartbeat costs more than in v2. Moving the `at` timer cancels a scheduled job, schedules a new one, and runs a component mutation that deletes and inserts a timers row, on top of the row write (5 cancelled jobs for 5 beats, tested). Fine at a beat per 20 seconds (change 11).
- `inspect` answers START with `needs_input`, so "3 of this user's jobs are already running" needs a made-up worker ID (tested; change 7).

---

## The local workarounds left

| Where | What it does | The library change it stands in for |
| --- | --- | --- |
| `order/orders.ts`, `placeOrder` | Takes the stock before `create` | An effect on `create` |
| `ticket/ticket.ts`, `clocksFor` | Works out the clocks' start data for whoever creates a ticket | An effect on `create` |
| `subscription/subscriptions.ts`, `providerEvent` | Notes `providerEventAt` after a webhook's step | A guard per event; machine-owned fields |

## Layout

```
convex/
  schema.ts         the five scenarios' tables
  machines.ts       the root's v3 library bound to this schema and the root's machineStore component
  functions.ts      the guarded mutation builders: public, and internal (the only one that sends server events)
  timers.ts         the one timer mutation, which loads every machine with timers
  machineStore/     the root's component, re-exported so codegen writes only here
  lib/auth.ts       who's asking, for endpoints and guards
  order/            payment.ts and fulfillment.ts (two machines on orders), stock.ts, provider.ts, orders.ts
  subscription/     subscription.ts, provider.ts, subscriptions.ts
  approval/         review.ts (documents), approval.ts (approvals), approvals.ts
  ticket/           ticket.ts (three machines on tickets), tickets.ts
  job/              job.ts, jobs.ts
  */states.ts       each scenario's unions
  */*.test.ts       convex-test, on fake time
  */types.check.ts  compile-time probes (each @ts-expect-error must be an error)
  links.test.ts     checkLinks across all nine machines
  writeGuard.test.ts, writes.fixture.ts   the runtime write guard on every scenario's tables
scripts/diagrams.ts docs/diagrams.md, and the diagram blocks in this README
```
