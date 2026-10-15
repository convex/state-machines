# Scenarios A: five real-world machines on the v2 library

A stress test of the v2 design (`../README.md`, `../convex/lib/machine.ts`) on five scenarios, each in real code: its own unions in the schema, machines, endpoints, convex-test tests on fake time, compile-time probes and diagrams. The library is the root's, unchanged. Where something couldn't be expressed, the workaround is local to this folder and the library change it stands in for is written down. The point was to find what breaks, so most of this is about that.

```bash
cd scenarios-a       # no node_modules of its own: everything resolves from the root's
npm run check        # tsc on convex/ and scripts/, 39 tests, the diagrams (docs/ and this README) up to date
npm run diagrams     # rewrite docs/diagrams.md and the diagram blocks in this README
```

## Summary

### Verdicts

| | Scenario | Verdict | The pattern |
| --- | --- | --- | --- |
| 1 | E-commerce order | Fits with a pattern | Two machines on one row, linked through the row's own ID |
| 2 | SaaS subscription | Fits with a pattern, except the dated timers | An ordering guard on every webhook transition |
| 3 | Document approval | Fits with a pattern, except the fan-out | Child machines and a join guard |
| 4 | Support ticket | Fits with a pattern, strained | A machine per clock, with absorbing receivers |
| 5 | AI generation jobs | Fits with a pattern, except the growing backoff | Re-enter to restart a timer; a decision state after a timeout |

None needed a different design, and none fit as is. Only the order needed no local workaround; the others needed two or three each. The "except" parts don't fit the library: they run on the workarounds below.

### Recurring patterns

- **The due time is in the state's data** (subscription, ticket, jobs: 5 states). The library arms a timer `after.ms` from entering a state, the same for every row. Dunning on days 1, 3 and 7, a pause until a date, a backoff that grows, an SLA that depends on priority and resumes with what was left: each state keeps its due time in its data (`nextRetryAt`, `resumeAt`, `retryAt`, `dueAt`), and `lib/dueAt.ts` moves the timer there after the step.
- **Guarded alternatives** (subscription, approval, jobs: 4 events). "Retry if any are left, otherwise give up", and the join, "approve if this was the last, otherwise stay". The runtime runs a list of transitions in order; the types reject every list (gap 2), so `lib/oneOf.ts`.
- **Data the machine owns in every state** (subscription's `plan`, approval's `approverId`). A field union has no shared part, and a plain field next to it is the app's, which any mutation can write. So every member repeats it, and every effect carries it forward. Safe (forgetting it is a compile error) and repetitive: 10 of the subscription's 12 effects copy `state.plan`.
- **Sibling machines on one row** (order: 2, ticket: 3). For things that happen at once: the money and the goods, a ticket and its two clocks. A link to `_id` tells a sibling in the same transaction, and a guard reads a sibling's field for free. This worked well.
- **A requesting state for slow calls** (order's `capturing` and `refunding`, subscription's `charging`). A step is a mutation, so the effect schedules an action and the state says the call is out; the answer comes back as an event, deduplicated by the provider's ID. Clean.
- **Re-enter to restart a timer** (jobs' heartbeat, approval's reassign). Staying put keeps the deadline; a `to` back into the same state arms a new one. Each heartbeat is a cancelled job, a new one and a write, and the effect copies the state's data to re-enter it.
- **Absorbing receivers** (ticket). A link the target refuses rolls the sender's step back, so a receiver has to accept every event in every state it can be in by then. The done clocks absorb with empty self-transitions, so `met` and `breached` can't be final.
- **The endpoint finishes the step** (approval's fan-out, the ticket's START, the subscription's `providerEventAt`, and every `align`). What the machine can't declare, the endpoint does in the same transaction. Each is a rule that every other caller has to know.

### Library gaps, ranked by how often they bit

1. **A timer's due time can't come from the state.** 3 scenarios, 5 states. Wanted: `after: { at: "resumeAt", to, effect }`, or `ms: (state, row) => number`, so the manifest and the diagram show it too. The workaround reaches into the library's raw db and timer args, only runs where it's called (a test shows a direct `send` backing off 2.5 seconds early), and the diagrams still draw the placeholder `after.ms`.
2. **A list of transitions for one event doesn't type-check.** 3 scenarios, 4 events. Any list, even of one item, is "not assignable to type 'never'". `OnCheck` maps over `On[E]`, which isn't a bare type parameter, so the mapped type isn't homomorphic on the tuple: it maps `length` and the array's methods too, and `length: 2` against a reason string collapses the intersection to `never`. The fix is one helper type with `L extends readonly unknown[]`. `job/types.check.ts` pins it. Through `oneOf`, a mistake in one alternative is reported on the whole list.
3. **The diagrams misdraw what the machines do.** 3 scenarios. Dated timers show their placeholder ("after 2592000 s" for a pause until a date). Durations are raw seconds ("after 1209600 s" is 14 days). A state in two groups (the subscription's `live` and `owing`) is declared inside two composite states, which Mermaid can't draw faithfully, since a node has one parent (inferred from the output; the diagrams weren't rendered here). The ticket's absorbing self-loops are noise.
4. **Links name one row, carry no payload, and are all or nothing.** 2 scenarios. The approval's REJECTED can't say why, so the document's effect reads the sender's row, after normalising `sender.id`, a plain string. Closing a round's other approvals isn't a link at all. And a link the target refuses throws LINK_REJECTED and rolls back the sender: nothing checks that the receiver accepts the event in the state it will be in, only that it receives it somewhere (`checkLinks`). Wanted: a payload on `sends`, a fan-out form (`to: { index, eq }`), and either a per-state check or a link that may be refused.
5. **`create` can only insert.** 2 scenarios. It has no guard, effect or links, starts a row's other machines only in states with no data and no timer, and its type asks for a sibling's rev that it then overwrites with 0 (`fulfilmentRev: 0` in `order/orders.ts`). So the order takes its stock in the endpoint before `create`, and the ticket has `not_started` clocks and two START sends after it. Wanted: an initial effect with `starts` and `sends`, and the siblings' initial data.
6. **Nothing is shared by every state.** 2 scenarios (the pattern above). Wanted: machine-owned fields outside the union, written only by steps, covered by the write guard, and not repeated by effects.
7. **A timer has one target and no guard.** 1 scenario. A heartbeat timeout either retries or gives up, so `running` times out to `stalled`, whose effect schedules RECOVER, whose guarded alternatives decide: an extra state and a hop. RECOVER has to be a caller event, because a machine can't send to itself. Wanted: `after` taking guarded alternatives, like `on`.
8. **No guard for a whole event or machine.** 1 scenario. The subscription's `newer` is on all 5 transitions a webhook drives, and nothing says when a sixth forgets it. Wanted: `events: { RENEWED: { fields, guard: "newer" } }`.
9. **A version's manifest is stored only by `create`.** 1 scenario, latent in all. After a deploy that changes a machine, steps on existing rows record the new version, whose manifest isn't stored until a row is created. A test pins it. Wanted: register it on a version's first step too.
10. **Groups can't stay put, and final states can't absorb.** 1 scenario. Per-state empty transitions instead.
11. **The messages.** Adding a state gives one error of about 1,300 characters with "Property 'grace' is missing" inside, and a missing `after` reads "`${string} isn't a transition option`".

### What makes me doubt the design

- **The machines hold the rules, but not all the rules are in the machines.** Four of the workarounds live in endpoints: align the timer (every endpoint in three scenarios), close the round, start the clocks, note the provider event. None is visible to the manifest, the types, the write guard or `checkLinks`, and each is what a coding agent adding an endpoint would skip. Two tests show the cost: a backoff 2.5 seconds early, and a ticket whose every reply throws.
- **Linked machines have to agree on each other's states, and nothing checks it.** Transactional links are the best part of the design: the order's cancel and the ticket's clocks move with their sender or not at all. But that turns any mismatch into a failed user action, because a receiver that doesn't take the event in its current state makes the sender's step throw. The ticket's clocks had to be made total by hand.
- **The write guard protects the state, not what the rules depend on.** The join counts approvals by `round`, the webhook guard compares `providerEventAt`, the clocks were set from `priority`, and stock is shared by every order. All are app data any mutation can write, and each can break a machine without touching its state.
- **Every timed state's member has a `timer`, but most real timers here weren't a fixed time after entry.** Of the 12 timed states, 5 needed a due time from their data. "Leaving the state drops the timer" held up everywhere; "when it's due" is too simple.

### On the agent-proofing notes

The write guard caught every direct state write tried, in all five: at compile time (the `types.check.ts` probes) and at runtime, through casts (`writeGuard.test.ts`). The optional fields are the weak side. The root's lint rules (`../eslint-rules/`, added while this ran) refuse an optional or nullable field on a table that holds a machine's state, which by their README covers most of the temptations in the notes below (`refundReason?`, `slaPausedAt?`, `lastHeartbeatAt?` on the row). But they skip `scenarios-*/` (there's no ownership file for this app), and they allow what's left: optional data inside one state's member (`graceEndsAt?` in `past_due` is the migration's hidden state), and required app fields the rules depend on (`round`, `providerEventAt`, `priority`, stock).

### Checks

`npm run check`, after the last change: `tsc --noEmit` clean on `convex/` and on `scripts/`; 39 tests in 7 files pass (order 9, subscription 10, approval 6, ticket 6, jobs 6, links 1, write guard 1); `docs/diagrams.md` and this README's diagrams are up to date; every `@ts-expect-error` in the five `types.check.ts` files is a real error. `checkLinks` finds no problems across the nine machines. `npm run codegen` (a local anonymous backend on ports 3250 and 3251) pushed every function and schema, and its `_generated/api.d.ts` matched the hand-edited one apart from one module line I'd missed (`lib/oneOf`). The Mermaid wasn't rendered here.

---

## 1. E-commerce order

**The story.** A customer orders; stock is taken at checkout, and the card is authorised. For 30 minutes the customer can cancel for free; then the money is captured. The warehouse packs once that window has closed and ships once the money is in. An unpaid order gives its stock back after 30 minutes, a declined capture voids the order, and a return restocks and refunds.

**The schema** (`order/states.ts`: two union fields on one row, abridged):

```ts
export const orderPayment = v.union(
  v.object({ status: v.literal("awaiting"), timer: machineTimer }), // unpaid after 30 minutes
  v.object({ status: v.literal("authorised"), authorisationId: v.string(), timer: machineTimer }), // the free window
  v.object({ status: v.literal("capturing"), authorisationId: v.string() }),
  v.object({ status: v.literal("captured"), chargeId: v.string(), capturedAt: v.number() }),
  v.object({ status: v.literal("refunding"), chargeId: v.string() }),
  v.object({ status: v.literal("refunded"), chargeId: v.string(), refundedAt: v.number() }),
  v.object({ status: v.literal("voided"), reason: v.union(v.literal("cancelled"), v.literal("unpaid"), v.literal("declined")), voidedAt: v.number() }),
);
export const orderFulfilment = v.union(
  v.object({ status: v.literal("unfulfilled") }),
  v.object({ status: v.literal("packed"), packedAt: v.number() }),
  v.object({ status: v.literal("shipped"), carrier: v.string(), trackingNumber: v.string(), shippedAt: v.number() }),
  v.object({ status: v.literal("delivered"), trackingNumber: v.string(), deliveredAt: v.number() }),
  v.object({ status: v.literal("returned"), trackingNumber: v.string(), returnedAt: v.number() }),
  v.object({ status: v.literal("cancelled"), cancelledAt: v.number() }),
);
// orders: { customerId, lines, total, payment, paymentRev, fulfilment, fulfilmentRev }
// products: { name, price, stock }
```

**The machines** (`order/payment.ts`, `order/fulfilment.ts`, abridged):

```ts
// payment
groups: {
  cancellable: { states: ["awaiting", "authorised"],
    on: { CANCEL: { to: "voided", effect: "cancelFree", sends: { machine: "fulfilment", event: "ORDER_CANCELLED", to: "_id" } } } },
},
states: {
  awaiting: { after: { ms: WINDOW_MS, to: "voided", effect: "expireUnpaid", sends: cancelFulfilment },
              on: { AUTHORISED: { to: "authorised", effect: "hold" } } },
  authorised: { after: { ms: WINDOW_MS, to: "capturing", effect: "requestCapture" } }, // schedules the provider's call
  capturing: { on: { CAPTURED: { to: "captured", effect: "recordCapture" },
                     CAPTURE_FAILED: { to: "voided", effect: "decline", sends: cancelFulfilment } } },
  // captured, refunding, refunded, voided
},
// fulfilment: the sibling's field, read by a guard, costs nothing
packed: { on: { SHIP: { to: "shipped", guard: "paymentCaptured", effect: "ship" } } },
paymentCaptured: (_ctx, { row }) => row.payment.status === "captured",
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
    awaiting : timer
    state "Authorised" as authorised
    authorised : authorisationId, timer
  }
  note right of cancellable : Free to cancel
  [*] --> awaiting
  cancellable --> voided : CANCEL / cancelFree, sends ORDER_CANCELLED to fulfilment
  awaiting --> authorised : AUTHORISED / hold
  awaiting --> voided : after 1800 s / expireUnpaid, sends ORDER_CANCELLED to fulfilment
  authorised --> capturing : after 1800 s / requestCapture
  capturing --> captured : CAPTURED / recordCapture
  capturing --> voided : CAPTURE_FAILED / decline, sends ORDER_CANCELLED to fulfilment
  captured --> refunding : RETURNED from fulfilment / requestRefund
  refunding --> refunded : REFUNDED / recordRefund
  refunded --> [*]
  voided --> [*]
```
<!-- /diagram -->

<!-- diagram:fulfilment -->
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

**Verdict: fits with a pattern, two machines on one row.** The payment and the fulfilment move on their own and tell each other through the row's own ID. "Shipping needs the payment captured" is a guard on the sibling's field, read with the row, and `inspect` gives the reason. The free window is just `authorised`'s timer: leaving the state drops the capture.

**What was awkward.**
- `create` has no guard or effect, so the stock is reserved in `placeOrder` before the machines exist, and every way out (cancel, unpaid, declined, returned) has to put it back: four effects call `releaseStock`.
- `payment.create` needs `fulfilmentRev: 0`. Its type asks for the sibling's rev, and the runtime overwrites it with 0 (`order/types.check.ts`).
- Stock contention. Every checkout, cancel and return of a product reads and writes its one `products` row, so they serialise per product: Convex retries the loser of each conflict. It's correct (the last T-shirt sells once, tested), but a hot product is a queue. The machines neither help nor hurt; stock is app data, and sharding it or a reservations table would be app work.
- Cross-machine event names are strings. A `sends` naming an event the target doesn't receive compiles; `links.test.ts` catches it.
- Effects get the plain `MutationCtx` and endpoints the guarded one, and neither is assignable to the other, so `stock.ts` types its ctx by hand.

**Library changes wanted.** An initial effect for `create` (gap 5); `CreateFields` leaving out every machine's rev on the row; one ctx type for effects and endpoints.

**Agent-proofing.**
- *Optional fields.* The obvious schema is one `status` with `authorisationId?`, `chargeId?` and `trackingNumber?` next to it. The unions make that impossible for the machines' own data. Nothing stops an agent adding `refundReason?: string` beside them and writing it from any mutation.
- *Direct writes.* Patching `fulfilment` or `paymentRev`, or inserting an order, is a compile error and throws STATE_WRITE_OUTSIDE_MACHINE at runtime (`order/types.check.ts`). Caught.
- *Not caught.* Stock is app data: an endpoint that restocks and then sends CANCEL restocks twice, because the effect does it too. A raw `mutation` from `_generated/server` gets an unguarded db: the root's lint rules refuse that import, but they don't lint this folder.

---

## 2. SaaS subscription

**The story.** A customer subscribes and gets 14 days free. Then they're billed every 30 days by a payment provider whose webhooks report renewals and failures, possibly twice and out of order. A failed payment starts dunning: the invoice is retried 1, 3 and 7 days after the failure, and when the last retry fails, the customer gets 3 days' grace before the subscription is canceled. Customers can change plan mid-cycle (prorated), pause until a date, resume early, and cancel. The `grace` state was added after the rest, as a migration.

**The schema** (`subscription/states.ts`: one union field):

```ts
export const subscriptionBilling = v.union(
  v.object({ status: v.literal("trialing"), plan, timer: machineTimer }),
  v.object({ status: v.literal("active"), plan, periodStart: v.number(), periodEnd: v.number() }),
  v.object({ status: v.literal("past_due"), plan, invoiceId: v.string(), failedAt: v.number(), retries: v.number(), nextRetryAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("charging"), plan, invoiceId: v.string(), failedAt: v.number(), retries: v.number() }),
  v.object({ status: v.literal("grace"), plan, invoiceId: v.string(), endsAt: v.number(), timer: machineTimer }), // added later
  v.object({ status: v.literal("paused"), plan, resumeAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("canceled"), plan, canceledAt: v.number(), reason: v.union(v.literal("requested"), v.literal("unpaid")) }),
);
// subscriptions: { accountId, billing, billingRev, providerEventAt }
// billingAdjustments: { subscriptionId, amount, reason, from, to }
```

**The machine** (`subscription/subscription.ts`, abridged):

```ts
groups: {
  live: { states: ["trialing", "active", "past_due", "charging", "grace", "paused"],
          on: { CANCEL: { to: "canceled", effect: "cancelRequested" } } },
  owing: { states: ["past_due", "charging", "grace"],
           on: { RENEWED: { to: "active", guard: "newer", effect: "renew" } } },
},
states: {
  trialing: { after: { ms: TRIAL_MS, to: "active", effect: "startPeriod" },
              on: { CHANGE_PLAN: { guard: "otherPlan", effect: "switchTrialPlan" } } }, // stays: the trial's timer runs on
  active: { on: {
    RENEWED: { guard: "newer", effect: "renew" },
    PAYMENT_FAILED: { to: "past_due", guard: "newer", effect: "startDunning" },
    CHANGE_PLAN: { guard: "otherPlan", effect: "prorate" }, // stays, and records the proration
    PAUSE: { to: "paused", guard: "futureDate", effect: "pause" } } },
  past_due: { after: { ms: DAY, to: "charging", effect: "retryCharge" } }, // really at nextRetryAt (lib/dueAt.ts)
  charging: { on: { PAYMENT_FAILED: oneOf(
    { to: "past_due", guard: ["newer", "retriesLeft"], effect: "nextRetry" },
    { to: "grace", guard: "newer", effect: "startGrace" }) } },
  grace: { after: { ms: GRACE_MS, to: "canceled", effect: "cancelUnpaid" } },
  paused: { after: { ms: PERIOD_MS, to: "active", effect: "resume" }, // really at resumeAt
            on: { RESUME: { to: "active", effect: "resume" } } },
  canceled: { final: true },
},
// newer: (_ctx, { row, event }) => event.occurredAt >= row.providerEventAt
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
    trialing : plan, timer
    state "Active" as active
    active : plan, periodStart, periodEnd
    state "Past due" as past_due
    past_due : plan, invoiceId, failedAt, retries, nextRetryAt, timer
    state "Retrying the charge" as charging
    charging : plan, invoiceId, failedAt, retries
    state "Grace period" as grace
    grace : plan, invoiceId, endsAt, timer
    state "Paused" as paused
    paused : plan, resumeAt, timer
  }
  note right of live : Live
  state owing {
    state "Past due" as past_due
    past_due : plan, invoiceId, failedAt, retries, nextRetryAt, timer
    state "Retrying the charge" as charging
    charging : plan, invoiceId, failedAt, retries
    state "Grace period" as grace
    grace : plan, invoiceId, endsAt, timer
  }
  note right of owing : Owing
  [*] --> trialing
  live --> canceled : CANCEL / cancelRequested
  owing --> active : RENEWED [newer] / renew
  trialing --> trialing : CHANGE_PLAN [otherPlan] / switchTrialPlan
  trialing --> active : after 1209600 s / startPeriod
  active --> active : RENEWED [newer] / renew
  active --> past_due : PAYMENT_FAILED [newer] / startDunning
  active --> active : CHANGE_PLAN [otherPlan] / prorate
  active --> paused : PAUSE [futureDate] / pause
  past_due --> charging : after 86400 s / retryCharge
  charging --> past_due : PAYMENT_FAILED [newer, retriesLeft] / nextRetry
  charging --> grace : PAYMENT_FAILED [newer] / startGrace
  grace --> canceled : after 259200 s / cancelUnpaid
  paused --> active : RESUME / resume
  paused --> active : after 2592000 s / resume
  canceled --> [*]
```
<!-- /diagram -->

**The webhooks.** Duplicates: the provider's event ID is the step's `requestId`, so a redelivery returns the first result, and the same ID with another payload throws REQUEST_ID_REUSED (tested). Receipts live in the history component, so this needs `rev` and history on the machine. Out of order: every webhook says when it happened, and `newer` refuses one older than the newest applied, which the webhook endpoint notes in `providerEventAt` after each step (tested: a late failure doesn't undo a renewal). The limits: receipts are kept only for steps that moved, so a refused stale event is decided again on redelivery (harmless); with `keep: 200`, a duplicate more than 200 steps later would run again; and timestamps can tie, which `>=` lets through.

**The migration: adding `grace`.** Exactly what it took (`git diff a52e5e4 9a6a9f1 -- scenarios-a`):

1. Add the member to the union. No backfill: no row is in it, every row still validates, a deploy accepts it. The compiler's one error is on `states`: "Property 'grace' is missing in type ...", inside about 1,300 characters of types.
2. Add `grace: { label: "Grace period" }`. The member has a `timer`, so the next error: "Property 'after' is missing ... but required in type '{ after: `${string} isn't a transition option` & { ms: number; }; }'". Right property, misleading reason.
3. Point the last failed retry at `grace`, keeping the old effect: "cancelUnpaid returns canceled's data, not grace's". Caught, on the whole `oneOf` list.
4. A new effect, `startGrace`, returning `grace`'s data. `cancelUnpaid` moves to `grace`'s timer, and its `state` narrows to `grace` by itself.
5. **Not flagged:** putting `grace` in the `live` group (CANCEL) and the `owing` group (RENEWED). Without them it compiles, and a customer who pays during grace is refused, then canceled 3 days later. A test covers it now.
6. **Not flagged:** app code over statuses. An access check written as `status === "active" || ...` quietly says no in grace. Written as a `Record` over every status (`hasAccess` in `subscription.ts`), adding a state stops the build (probe).
7. In flight: a row in `charging` on its last retry goes to `grace` when the answer comes. Rows in `past_due` keep their scheduled jobs; the timer's args didn't change.
8. The machine's version hash changed, so existing rows' steps record the new version, whose manifest isn't stored until a row is created (gap 9, tested).

Not tried here, but it follows: removing or renaming a state is a data migration first, because every row still in it fails the deploy's schema check. The script that moves them has to write the field through the raw db, since the guard refuses it. Adding a field to an existing member is the same: a backfill, or `v.optional`, which is what the unions were meant to avoid.

**Verdict: fits with a pattern, an ordering guard on every webhook transition, except the dated timers.** The trial, the plan change (staying put keeps the trial's timer; mid-cycle, it records the proration), dunning, grace and pauses all read as rules, and each refusal comes with its guard's reason (tested). Retries on days 1, 3 and 7 and a pause until a date don't fit the library's timers: they run on `lib/dueAt.ts`.

**What was awkward.**
- `plan` in all seven members; 10 of the 12 effects copy it.
- `newer` on five transitions, and the endpoint noting `providerEventAt` after each step.
- The placeholder `ms` on `past_due` and `paused` (a day, 30 days), which the diagram shows as the real thing.
- `charging` exists only because the retry is an action: a requesting state, as in the order.
- Trial-to-active and pause-to-active start a period the app invents (`Date.now() + PERIOD_MS`), while renewals take the provider's. Two sources for the period: the domain's problem, but the machine makes it easy to miss.

**Library changes wanted.** `after: { at }` (gap 1), lists that type-check (gap 2), a guard per event (gap 8), machine-owned shared fields (gap 6), manifests registered on a version's first step (gap 9).

**Agent-proofing.**
- *Optional fields.* The migration is where an agent reaches for one: `graceEndsAt?: number` on `past_due`, or on the row, instead of a state. It compiles, and nothing in the library can see that the machine just grew a hidden state. The root's lint rules would refuse it on the row, but not inside `past_due`'s member. `plan` as a plain top-level field is the obvious design too, and then any mutation changes it without proration.
- *Direct writes.* Changing the plan by patching `billing`, or touching `billingRev`, is a compile error and throws at runtime (probe). Caught. An effect that forgets `plan` is a compile error (probe).
- *Not caught.* `providerEventAt` is app data, and a time in the future blocks every webhook until then (probe). A new webhook transition without `newer` compiles. A send that skips `align` leaves `paused` firing 30 days after it started, whatever date the customer picked.

---

## 3. Document approval

**The story.** An owner submits a document to N approvers. Each has 48 hours before their approval escalates to the owner. The document is approved when everyone approves, and rejected as soon as anyone rejects, which ends the round for the others. Only the listed approvers can decide, and the owner or an admin can reassign an approval. A rejected document can be changed and submitted again, as a new round.

**The schema** (`approval/states.ts`):

```ts
export const documentReview = v.union(
  v.object({ status: v.literal("draft") }),
  v.object({ status: v.literal("in_review"), round: v.number(), submittedAt: v.number() }),
  v.object({ status: v.literal("approved"), round: v.number(), approvedAt: v.number() }),
  v.object({ status: v.literal("rejected"), round: v.number(), rejectedBy: v.string(), reason: v.string(), rejectedAt: v.number() }),
);
export const approvalDecision = v.union(
  v.object({ status: v.literal("pending"), approverId: v.string(), timer: machineTimer }), // escalates after 48 hours
  v.object({ status: v.literal("escalated"), approverId: v.string(), escalatedAt: v.number() }),
  v.object({ status: v.literal("approved"), approverId: v.string(), decidedAt: v.number() }),
  v.object({ status: v.literal("rejected"), approverId: v.string(), reason: v.string(), decidedAt: v.number() }),
  v.object({ status: v.literal("cancelled"), approverId: v.string(), cancelledAt: v.number() }),
);
// documents: { ownerId, title, review, reviewRev }
// approvals: { documentId, round, decision }, by (documentId, round) and by (decision.approverId, decision.status)
```

**The machines** (`approval/review.ts`, `approval/approval.ts`, abridged):

```ts
// review: the join
editable: { states: ["draft", "rejected"],
  on: { SUBMIT: { to: "in_review", guard: ["isOwner", "hasApprovers"], effect: "submit", starts: "approval" } } },
in_review: { on: {
  APPROVED: oneOf(
    { to: "approved", guard: "allApproved", effect: "approve" }, // reads the round's approvals
    { label: "Others still to decide" }),                         // stays
  REJECTED: { to: "rejected", effect: "reject" } } },             // reads the reason off the sender's row
// approval: one per approver per round
undecided: { states: ["pending", "escalated"], on: {
  APPROVE: { to: "approved", guard: ["isApprover", "roundOpen"], effect: "approve", sends: toReview("APPROVED") },
  REJECT: { to: "rejected", guard: ["isApprover", "roundOpen"], effect: "reject", sends: toReview("REJECTED") },
  REASSIGN: { to: "pending", guard: ["canReassign", "notOnRound"], effect: "reassign" }, // a fresh 48 hours
  ROUND_CLOSED: { to: "cancelled", guard: "roundOver", effect: "close" } } },
pending: { after: { ms: ESCALATE_AFTER_MS, to: "escalated", effect: "escalate" } },
// isApprover: (_ctx, { state, actor }) => actor?.id === state.approverId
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
  editable --> in_review : SUBMIT [isOwner, hasApprovers] / submit, starts a approval
  in_review --> approved : APPROVED from approval [allApproved] / approve
  in_review --> in_review : APPROVED from approval
  in_review --> rejected : REJECTED from approval / reject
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
    pending : approverId, timer
    state "Escalated" as escalated
    escalated : approverId, escalatedAt
  }
  note right of undecided : Waiting for a decision
  [*] --> pending
  undecided --> approved : APPROVE [isApprover, roundOpen] / approve, sends APPROVED to review
  undecided --> rejected : REJECT [isApprover, roundOpen] / reject, sends REJECTED to review
  undecided --> pending : REASSIGN [canReassign, notOnRound] / reassign
  undecided --> cancelled : ROUND_CLOSED [roundOver] / close
  pending --> escalated : after 172800 s / escalate
  approved --> [*]
  rejected --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern, child machines and a join guard, except the fan-out.** Each approver has their own row, timer and rules. The parent's join is a guard over the children, run in the same transaction as the last child's step, so two last approvals at once conflict and one retries, instead of both missing the join (by Convex's OCC; convex-test runs one mutation at a time, so this isn't tested). "Only listed approvers" is a guard on the state's own `approverId`, and reassigning re-enters `pending`. What doesn't fit: ending the round for the others is a send to many rows, which a link can't do.

**What was awkward.**
- The fan-out. After a rejection, the `decide` endpoint closes the round's other approvals itself, in the same transaction, with ROUND_CLOSED: a caller event whose guard refuses it while the round is open. Any other code that rejects has to know.
- REJECTED carries no reason, so the document's effect reads it off the sender's row, after normalising `sender.id` (a plain string) to an `Id<"approvals">` (probe).
- "Others still to decide" is a real step: each approval but the last bumps `reviewRev` and writes a history row, so the history is N in_review-to-in_review steps.
- `roundOpen` reads the parent on every decision, and the join reads the whole round on every approval.
- `approverId` in all five members (gap 6).

**Library changes wanted.** Fan-out `sends` (`to: { index: "by_document_round", eq: [...] }`), a payload on `sends`, a typed `sender` (gap 4).

**Agent-proofing.**
- *Optional fields.* An agent's first schema is `approvals: { approverId, decision? }[]` on the document, or `approvedBy: string[]`. It compiles, and loses each approver's own timer and guard. Inside the union, a `decision?` can't exist.
- *Direct writes.* Approving by patching `decision`, or inserting an approval, is a compile error and throws (probe). Caught.
- *Not caught.* `round` is app data, and the join counts by it: patching it drops an approval from its round's join (probe). Outside a step, `approval.create` isn't checked against any `starts`, so any mutation can add an approver to a round in review (probe). And a new endpoint that rejects without the fan-out leaves the others pending: their APPROVE is refused (`roundOpen`), but 48 hours later their escalations still tell the owner about a round that's over.

---

## 4. Support ticket

**The story.** A customer opens a ticket, normal or urgent. The first public reply is due in 8 hours, or 1 for urgent; the resolution in 3 days, or 4 hours. The resolution clock stops while the agent waits on the customer, and starts again with what was left. A solved ticket closes itself after 7 days unless the customer replies, which reopens it and restarts the resolution clock with its remaining time.

**The schema** (`ticket/states.ts`: three union fields on one row):

```ts
export const ticketLifecycle = v.union(
  v.object({ status: v.literal("open") }),
  v.object({ status: v.literal("pending_customer"), askedAt: v.number() }),
  v.object({ status: v.literal("on_hold"), reason: v.string() }),
  v.object({ status: v.literal("solved"), solvedAt: v.number(), timer: machineTimer }), // closes after 7 days
  v.object({ status: v.literal("closed"), closedAt: v.number() }),
);
export const firstResponseSla = v.union(
  v.object({ status: v.literal("not_started") }), // only because create can't start it
  v.object({ status: v.literal("due"), dueAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("met"), respondedAt: v.number() }),
  v.object({ status: v.literal("breached"), breachedAt: v.number() }),
);
export const resolutionSla = v.union(
  v.object({ status: v.literal("not_started") }),
  v.object({ status: v.literal("running"), dueAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("paused"), remainingMs: v.number() }),
  v.object({ status: v.literal("breached"), breachedAt: v.number() }),
  v.object({ status: v.literal("met"), remainingMs: v.number() }),
);
// tickets: { customerId, subject, priority, lifecycle, lifecycleRev, firstResponse, resolution }
```

**The machines** (`ticket/ticket.ts`, abridged):

```ts
// The lifecycle tells both clocks, on the same row.
unsolved: { states: ["open", "pending_customer", "on_hold"],
  on: { SOLVE: { to: "solved", effect: "solve", sends: [responded, toResolution("SOLVED")] } } },
open: { on: {
  AGENT_REPLY: { sends: responded }, // stays
  ASK_CUSTOMER: { to: "pending_customer", effect: "ask", sends: [responded, toResolution("PAUSE")] },
  HOLD: { to: "on_hold", effect: "hold" },
  CUSTOMER_REPLY: {} } },
pending_customer: { on: { CUSTOMER_REPLY: { to: "open", sends: toResolution("RESUME") } } },
solved: { after: { ms: AUTO_CLOSE_MS, to: "closed", effect: "close" },
          on: { CUSTOMER_REPLY: { to: "open", sends: toResolution("REOPENED") } } },
// The resolution clock. pause: remainingMs = dueAt - now; resume: dueAt = now + remainingMs.
running: { after: { ms: RESOLUTION_MS.normal, to: "breached", effect: "breach" }, // really at dueAt
           on: { PAUSE: { to: "paused", effect: "pause" }, SOLVED: { to: "met", effect: "meet" } } },
paused: { on: { RESUME: { to: "running", effect: "resume" }, SOLVED: { to: "met", effect: "meet" } } },
met: { on: { REOPENED: { to: "running", effect: "resume" } } },
breached: { on: { PAUSE: {}, RESUME: {}, SOLVED: {}, REOPENED: {} } }, // absorbs: a refused link would throw
```

**The diagrams:**

<!-- diagram:links:ticket -->
```mermaid
flowchart TB
  subgraph ticket["ticket machine, on tickets.lifecycle"]
    direction LR
    ticket_start(( )) --> ticket_open
    ticket_solved["Solved"]
    ticket_closed(["Closed"])
    subgraph ticket_unsolved["Unsolved"]
      ticket_open["Open"]
      ticket_pending_customer["Waiting on the customer"]
      ticket_on_hold["On hold"]
    end
    ticket_unsolved --> ticket_solved
    ticket_open --> ticket_pending_customer
    ticket_open --> ticket_on_hold
    ticket_pending_customer --> ticket_open
    ticket_on_hold --> ticket_open
    ticket_solved --> ticket_open
    ticket_solved --> ticket_closed
  end
  subgraph firstResponse["firstResponse machine, on tickets.firstResponse"]
    direction LR
    firstResponse_start(( )) --> firstResponse_not_started
    firstResponse_not_started["Not started"]
    firstResponse_due["Due"]
    firstResponse_met["Met"]
    firstResponse_breached["Breached"]
    firstResponse_not_started --> firstResponse_due
    firstResponse_due --> firstResponse_met
    firstResponse_due --> firstResponse_breached
  end
  subgraph resolution["resolution machine, on tickets.resolution"]
    direction LR
    resolution_start(( )) --> resolution_not_started
    resolution_not_started["Not started"]
    resolution_running["Running"]
    resolution_paused["Paused"]
    resolution_breached["Breached"]
    resolution_met["Met"]
    resolution_not_started --> resolution_running
    resolution_running --> resolution_paused
    resolution_running --> resolution_met
    resolution_running --> resolution_breached
    resolution_paused --> resolution_running
    resolution_paused --> resolution_met
    resolution_met --> resolution_running
  end
  ticket_solved -.->|sends RESPONDED| firstResponse
  ticket_solved -.->|sends SOLVED| resolution
  ticket_open -.->|sends RESPONDED| firstResponse
  ticket_pending_customer -.->|sends RESPONDED| firstResponse
  ticket_pending_customer -.->|sends PAUSE| resolution
  ticket_open -.->|sends RESUME| resolution
  ticket_open -.->|sends REOPENED| resolution
```
<!-- /diagram -->

<!-- diagram:resolution -->
```mermaid
stateDiagram-v2
  direction LR
  state "Not started" as not_started
  state "Running" as running
  running : dueAt, timer
  state "Paused" as paused
  paused : remainingMs
  state "Breached" as breached
  breached : breachedAt
  state "Met" as met
  met : remainingMs
  [*] --> not_started
  not_started --> running : START / start
  running --> paused : PAUSE from ticket / pause
  running --> met : SOLVED from ticket / meet
  running --> breached : after 259200 s / breach
  paused --> running : RESUME from ticket / resume
  paused --> met : SOLVED from ticket / meet
  breached --> breached : PAUSE from ticket
  breached --> breached : RESUME from ticket
  breached --> breached : SOLVED from ticket
  breached --> breached : REOPENED from ticket
  met --> running : REOPENED from ticket / resume
```
<!-- /diagram -->

**Verdict: fits with a pattern, a machine per clock with absorbing receivers, but it's the most strained of the five.** The lifecycle reads well, and one agent action moves up to three machines in one transaction (tested). But the clocks are machines only because a state holds one timer; they need START sends after `create`; their done states have to absorb late events, so they can't be final; and pausing with the remaining time doesn't fit the library's timers at all (`lib/dueAt.ts`).

**What was awkward.**
- Two clocks at once means two more machines, because a state has one `timer`. Named timers per state would keep them in the lifecycle, but pausing one and not the other is state data again.
- `create` can't start the clocks (they'd start in timed states), so they begin in `not_started` and the `open` endpoint sends each a START. A ticket made with `create` alone has clocks that never start, and its first agent reply throws LINK_REJECTED (tested).
- Total receivers: the clocks must accept every event the lifecycle can send, in every state they can be in then. `breached` has four empty self-transitions. Getting one wrong is a runtime error in the sender's step, not a type error, and `checkLinks` can't see it.
- CUSTOMER_REPLY while open or on hold needs an explicit stay-put in each state, because a group can't stay put.
- Priority sets the clocks at START, and changing it later changes nothing (probe).
- The diagrams show the placeholder durations (3 days for an urgent ticket too) and the self-loops.

**Library changes wanted.** `after: { at }` (gap 1), `create` starting siblings in states with data (gap 5), a per-state check for links or links that may be refused (gap 4), final states that absorb named events and groups that stay put (gap 10). Perhaps several named timers per state.

**Agent-proofing.**
- *Optional fields.* The scenario that invites them most. The obvious design is `firstRespondedAt?`, `slaPausedAt?` and `slaRemainingMs?` on the ticket, patched by whichever endpoint remembers. It compiles, and nothing in the library sees it. With the unions, `remainingMs` exists only while paused or met.
- *Direct writes.* Pausing the SLA by patching `resolution`, or setting `lifecycleRev`, is a compile error and throws; handing `create` a running clock is refused (probe). Caught.
- *Not caught.* `create` without the START sends (tested); a send that skips `align` (the clocks fire at the placeholder, 8 hours or 3 days whatever the priority); a priority change after opening.

---

## 5. AI generation job queue

**The story.** A user enqueues prompts, as many as they like. A worker (a Convex action calling the model) claims the oldest queued job whose user has fewer than 3 running, sends heartbeats while it works, and reports success or failure. A failure retries after 1, 4 and 16 seconds, and the fourth failure is final. A worker that sends no heartbeat for 30 seconds loses the job, which is retried as if it had failed. The user can cancel a job until it finishes.

**The schema** (`job/states.ts`):

```ts
export const jobRun = v.union(
  v.object({ status: v.literal("queued"), attempt: v.number() }),
  v.object({ status: v.literal("running"), attempt: v.number(), workerId: v.string(), startedAt: v.number(), timer: machineTimer }), // heartbeat timeout
  v.object({ status: v.literal("stalled"), attempt: v.number() }),
  v.object({ status: v.literal("retrying"), attempt: v.number(), lastError: v.string(), retryAt: v.number(), timer: machineTimer }),
  v.object({ status: v.literal("succeeded"), attempt: v.number(), output: v.string(), finishedAt: v.number() }),
  v.object({ status: v.literal("failed"), attempts: v.number(), error: v.string(), failedAt: v.number() }),
  v.object({ status: v.literal("cancelled"), cancelledAt: v.number() }),
);
// jobs: { userId, prompt, run }, by (userId, run.status) and by run.status
```

**The machine** (`job/job.ts`, abridged):

```ts
live: { states: ["queued", "running", "stalled", "retrying"],
        on: { CANCEL: { to: "cancelled", guard: "isOwner", effect: "cancel" } } },
queued: { on: { START: { to: "running", guard: "underLimit", effect: "start" } } },
running: {
  after: { ms: HEARTBEAT_TIMEOUT_MS, to: "stalled", effect: "stall" }, // schedules RECOVER
  on: {
    HEARTBEAT: { to: "running", guard: "currentRun", effect: "beat" }, // re-enters: the timeout starts again
    SUCCEEDED: { to: "succeeded", guard: "currentRun", effect: "succeed" },
    FAILED: oneOf(
      { to: "retrying", guard: ["currentRun", "retriesLeft"], effect: "backOff" },
      { to: "failed", guard: "currentRun", effect: "giveUp" }) } },
stalled: { on: { RECOVER: oneOf(
  { to: "retrying", guard: "retriesLeft", effect: "backOff" },
  { to: "failed", effect: "giveUp" }) } },
retrying: { after: { ms: BACKOFF_MS[0], to: "queued", effect: "requeue" } }, // really at retryAt
// underLimit: the user's running jobs by index, .take(3), fewer than 3
// currentRun: event.attempt === state.attempt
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
    running : attempt, workerId, startedAt, timer
    state "Stalled" as stalled
    stalled : attempt
    state "Backing off" as retrying
    retrying : attempt, lastError, retryAt, timer
  }
  note right of live : Not finished
  [*] --> queued
  live --> cancelled : CANCEL [isOwner] / cancel
  queued --> running : START [underLimit] / start
  running --> running : HEARTBEAT [currentRun] / beat
  running --> succeeded : SUCCEEDED [currentRun] / succeed
  running --> retrying : FAILED [currentRun, retriesLeft] / backOff
  running --> failed : FAILED [currentRun] / giveUp
  running --> stalled : after 30 s / stall
  stalled --> retrying : RECOVER [retriesLeft] / backOff
  stalled --> failed : RECOVER / giveUp
  retrying --> queued : after 1 s / requeue
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```
<!-- /diagram -->

**Verdict: fits with a pattern, re-enter to restart a timer and a decision state after a timeout, except the growing backoff.** The concurrency limit is the best fit of anything here: a guard counting the user's other running rows runs in the claim's transaction, so two claims for the third slot conflict and one retries, and the claim loop simply tries the next job (`inspect` says why one was skipped). Each report carries its run's number, so a worker that lost its job can't touch the next run (tested). The heartbeat's re-entry, the stall's extra state and the backoff's due time are where it strains.

**What was awkward.**
- A heartbeat is a step that re-enters `running`: per beat, a cancelled scheduled job, a new one and a write (a test counts 5 cancelled jobs for 5 beats), and `beat` copies the state's data to re-enter it. A stay-put transition that restarts the timer would be one patch.
- The timeout can't choose between retrying and giving up, so `stalled` and RECOVER (gap 7). Only `stalled` accepts RECOVER, but any code can send it to a stalled job.
- The backoff grows (gap 1).
- Claims all read the same `queued` range and each moves a job out of it, so concurrent claims conflict with each other: in effect one claim at a time, however many workers. Fine for a few; a real queue would shard, or use the workpool component.
- The worker endpoints have to be internal: the machine's guard checks the run's number, not who's asking. The first draft had them public, where anyone could finish a job by guessing `attempt: 1`.

**Library changes wanted.** `after: { at }` or `ms: (state) => number` (gap 1), guarded `after` (gap 7), lists that type-check (gap 2), a stay-put transition that restarts its state's timer.

**Agent-proofing.**
- *Optional fields.* `workerId?`, `lastHeartbeatAt?` and `retryCount?` on the row. The tempting heartbeat is `ctx.db.patch("jobs", id, { lastHeartbeatAt: Date.now() })`: it compiles (app data), and the machine's timeout never moves, so every job stalls at 30 seconds while its worker is fine.
- *Direct writes.* Requeueing by patching `run`, or inserting a job, is a compile error and throws, and `create` can't start a job running (probe). Caught.
- *Not caught.* A new endpoint that calls `job.send` without `align` backs off 1 second every time (tested). A public worker endpoint.

---

## The local workarounds

| Where | What it does | The library change it stands in for |
| --- | --- | --- |
| `convex/lib/dueAt.ts` | Moves a timer to a due time in the state's data, after the step | `after: { at: "field" }` |
| `convex/lib/oneOf.ts` | Gives the type check a union of the alternatives instead of a list | `OnCheck` mapping over a type parameter |
| `approval/approvals.ts`, `decide` | Closes the round's other approvals after a rejection | fan-out `sends` |
| `ticket/tickets.ts`, `open` | Starts the two clocks after `create` | `create` starting siblings with data |
| `ticket/ticket.ts`, `met` and `breached` | Absorb late events, so no link is refused | a per-state link check, or links that may be refused |
| `job/job.ts`, `stalled` | Decides after a timeout | guarded `after` |
| `subscription/subscriptions.ts` | Notes `providerEventAt` after a webhook's step | a guard per event; machine-owned fields |

## Layout

```
convex/
  schema.ts         the five scenarios' tables
  machines.ts       the library bound to this schema and the root's history component
  functions.ts      the guarded mutation builders, which also load all nine machines
  timers.ts         the one timer mutation, which aligns a dated timer after each step
  lib/              dueAt.ts and oneOf.ts (the workarounds), auth.ts
  order/            payment.ts and fulfilment.ts (two machines on orders), stock.ts, provider.ts, orders.ts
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
