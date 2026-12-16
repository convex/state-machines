# Business workflows

A Convex app with five business workflows, built from nine state machines on `@convex-dev/state-machines`, installed as any app would. Each machine owns one field on its table, a union of its states. A timer's deadline is a field of its state. The library's `stateMachines` component delivers it from its one Batch Worker loop, and keeps every machine's history and any timer whose step is failing. App code writes through the guarded builders in `convex/functions.ts`, so it can only change a machine's state by sending it an event. Diagrams of every machine, generated from their definitions, are in [docs/diagrams.md](docs/diagrams.md).

## Running it

Run `npm install` at the repo root first: this folder's package resolves to the root's. The tests run from the root, with every other suite (`npm test`). From this folder:

- `npm run typecheck` typechecks `convex/` and `scripts/`.
- `npm test` runs the tests alone, on convex-test with fake time.
- `npm run diagrams` regenerates `docs/diagrams.md`.
- `npm run codegen` runs `convex dev --once` against a local anonymous deployment, which regenerates `convex/_generated/`.

## 1. E-commerce order

An order with a free cancellation window, shared stock and a payment provider. Two machines share the `orders` row: `payment` on `paymentState` and `fulfillment` on `fulfillmentState`. The customer's PLACE starts both, and the payment's start takes the stock, so any code that places an order does.

The payment waits for the provider's authorisation and voids itself after 30 unpaid minutes. Once authorised, the customer has 30 minutes to cancel for free before it asks the provider to capture. A return refunds through the provider. The fulfillment packs, ships and delivers, and its guards read the payment's state on the same row: no packing inside the window, no shipping before capture.

It shows:

- Two machines on one row.
- `after` timers. Their deadlines, `payBy` and `windowClosesAt`, are the library's to set.
- Guards that read a sibling's state.
- Roles: `customer`, and `warehouse` from a roles claim.
- Server events from the provider.
- Transition jobs that schedule capture and refund actions.
- Links both ways.

Cancellation and a decline callback tell fulfillment with `rollback`, so a refusal fails the step. Timers use `ignore` and record a refusal in history.

The stand-in provider saves a receipt under the operation ID before it calls back. If the action dies after taking payment, the five-minute timer checks the receipt and settles the order. With no receipt, the order goes to `capture_review` or `refund_review` for staff to check. A late result can still settle it. If the worker starts after the deadline, saving its receipt starts a fresh check. In a real integration, use the operation ID as the provider's idempotency key and look up the result with that same key.

The library keeps no request receipts, so the app has its own provider inbox. `lib/webhooks.ts` records each provider event ID in the `providerEvents` table, drops a redelivery, and refuses an ID reused for another event.

Files, in `convex/order/`:

- `states.ts`: the two machines' states, as two unions on the row.
- `payment.ts`: the `payment` machine, its rules then the code behind them.
- `fulfillment.ts`: the `fulfillment` machine, its rules then the code behind them.
- `stock.ts`: the stock every order shares, as plain app data.
- `orders.ts`: the endpoints, for the customer, the warehouse and the provider.
- `provider.ts`: a stand-in payment provider.
- `order.test.ts`: the tests.
- `types.check.ts`: compile-time checks.

## 2. SaaS subscription

One machine, `subscription`, on `subscriptions.state`. A 14-day trial turns active. A failed payment starts dunning: retries on days 1, 3 and 7 after the failure, then 3 days' grace, then canceled as unpaid. A renewal while it's owing makes it active again. The customer can change plan (prorated while active), pause until a date, resume early, or cancel.

It shows:

- `after` and `at` timers. The library sets the trial's end, `trialEndsAt`, from its `after`. The effects write the retry, grace and resume times.
- A job per invoice retry, with a five-minute deadline for the answer.
- Stay-put transitions: a plan change keeps the trial's deadline.
- Guarded alternatives.
- Transitions shared across states by spreading a constant.
- A record over every state (`hasAccess`), so a new state is a compile error until it's handled.

Each retry gets its own `opId`. A retry reply must match both the invoice and the current attempt. A separate payment can still settle that invoice. If the callback fails, the timer checks the original receipt, so a paid period starts when the provider took payment. With no receipt, the customer keeps access in `charge_review` while staff check the invoice. Cancelling during a charge ends access and keeps `reviewOpId` so staff can check whether money moved.

It uses the order's provider inbox, `lib/webhooks.ts`, which records each provider event ID and drops a redelivery. Webhooks can also arrive out of order, so the row keeps `providerEventAt`, the time of the newest provider event applied, and a `newer` guard on every webhook-driven transition refuses an older one. The effects on those transitions move it on. `plan` is a plain field on the row, so the write guard doesn't cover it.

Files, in `convex/subscription/`:

- `states.ts`: the subscription's states, as one union.
- `subscription.ts`: the machine, its rules then the code behind them.
- `subscriptions.ts`: the endpoints, for the customer and the provider's webhooks.
- `provider.ts`: a stand-in provider that retries an invoice.
- `subscription.test.ts`: the tests.
- `types.check.ts`: compile-time checks.

## 3. Document approval

A document's `review` on `documents.state`, and one `approval` row per approver on `approvals.state`. The owner submits with a list of approvers, and SUBMIT `creates` an approval for each. Only the review can: an approval's start event comes from the review machine.

Each decision tells the review with a `rollback` link. The review approves once its guard finds every approval of the round approved, and rejects on the first rejection, reading the reason from the rejecting approval. It then closes the round's other approvals with one fan-out link under `ignore`. Those that already decided refuse, the rejection stands, and the refusals are recorded in the review's history. Resubmitting starts a new round.

An approval escalates after 48 hours without a decision (an `at` timer on `overdueAt`) and tells the owner. The owner or an admin can reassign it, which restarts the 48 hours.

It shows:

- `creates`.
- Fan-out links.
- A join guard over an index.
- A role that reads another row (`manager`).
- An `at` timer that moves with its field.

Files, in `convex/approval/`:

- `states.ts`: the review's and the approvals' states.
- `review.ts`: the `review` machine, its rules then the code behind them.
- `approval.ts`: the `approval` machine, its rules then the code behind them.
- `approvals.ts`: the endpoints, for the owner and the approvers.
- `approval.test.ts`: the tests.
- `types.check.ts`: compile-time checks.

## 4. Support ticket

Three machines on one `tickets` row: the `lifecycle` that agents and customers move (open, waiting on the customer, on hold, solved, closed), and two SLA clocks, `firstResponse` and `resolution`, whose states don't follow the lifecycle's. The customer's OPEN starts all three, and each clock works out its due time from the priority. The resolution clock pauses while the ticket waits on the customer and starts again with what was left, including when a reply reopens a solved ticket. A solved ticket closes itself after 7 days, at its `closesAt`.

The lifecycle tells the clocks what happened with links under `ignore`. A clock that has already been met or breached refuses, and the lifecycle's step stands. A bug in a clock fails the step all the same.

It shows:

- Three machines on one row.
- `at` and `after` timers.
- `ignore` links.
- Roles: `customer` and `agent`.
- `purge`, which is internal only and needs `force` while any machine on the row could still move. The row's deadlines go with it.

Files, in `convex/ticket/`:

- `states.ts`: the three machines' states, on one row.
- `ticket.ts`: the three machines, their rules then the code behind them.
- `tickets.ts`: the endpoints, for the customer and the agents.
- `ticket.test.ts`: the tests.
- `types.check.ts`: compile-time checks.

## 5. AI generation jobs

One machine, `job`, on `jobs.state`, for a queue that workers outside Convex drain. A worker claims a queued job (a server START, guarded so a user has at most 3 running), sends heartbeats, and reports success or failure. Each heartbeat stays put and moves the `deadline` field, and the STALLED timer at that field moves with it. A failure or a stall retries after 1, 4 and 16 seconds, and the fourth is final. Every report carries its run's `attempt`, so a worker that lost its job can't touch the next run. The owner can cancel until it finishes.

It shows:

- Server events from internal endpoints.
- A guard that counts other rows in the same transaction.
- A timer that moves with a field.
- A timer whose event picks between alternatives.
- `history: false`, so heartbeats don't fill the history. It records nothing, and a refused event goes to the logs. A failing timer is still recorded, in the component.

Files, in `convex/job/`:

- `states.ts`: the job's states.
- `job.ts`: the machine, its rules then the code behind them.
- `jobs.ts`: the endpoints, for users and for the workers.
- `job.test.ts`: the tests.
- `types.check.ts`: compile-time checks.

## Shared files

- `convex/convex.config.ts`: installs the package's `stateMachines` component, which brings the Batch Worker the timers run on.
- `convex/schema.ts`: every table, with an index on each timer's deadline (`by_<stateField>_<at>`), which the timers' loop finds the rows due by.
- `convex/machines.ts`: the catalog of all nine machines, and in one line from `machines.defineFunctions()`, the delivery mutation, the timers' loop (`findDueTimers`, `deliverDueTimers`), and the operators' internal functions. A timer's event always has an unguarded way out, and a timer step that throws is recorded and retried after a backoff (1 minute, then 5, and so on) without holding up other rows: `listFailingTimers` lists it, `retryFailingTimers` tries it now once it's fixed, `wakeTimerLoop` wakes the loop after code that writes deadlines without the machines, and `pruneHistory` trims history.
- `convex/functions.ts`: the guarded `mutation` and `internalMutation` the app uses.
- `convex/lib/`: `auth.ts` (roles from the signed-in identity) and `webhooks.ts` (the provider inbox).
- Tests that cover several scenarios: `links.test.ts`, `transactions.test.ts`, `internal.test.ts`, `timers.test.ts`, `definitions.test.ts`, `inspect.test.ts` and `writeGuard.test.ts`, with their fixtures in `*.fixture.ts`. Each scenario's `types.check.ts`, and `catalog.types.check.ts`, are compile-time checks that only the typecheck runs.
