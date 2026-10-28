# Business workflows

A Convex app with five business workflows, built from nine state machines on `@convex-dev/state-machines`, installed as any app would. Each machine owns one field on its table, a union of its states. A machine with timers keeps them beside it on the row, and the library's `stateMachines` component keeps every machine's history. App code writes through the guarded builders in `convex/functions.ts`, so it can only change a machine's state by sending it an event. Diagrams of every machine, generated from their definitions, are in [docs/diagrams.md](docs/diagrams.md).

## Running it

Run `npm install` at the repo root first: this folder's package resolves to the root's. The tests run from the root, with every other suite (`npm test`). From this folder:

- `npm run typecheck` typechecks `convex/` and `scripts/`.
- `npm test` runs the tests alone, on convex-test with fake time.
- `npm run diagrams` regenerates `docs/diagrams.md`.
- `npm run codegen` runs `convex dev --once` against a local anonymous deployment, which regenerates `convex/_generated/`.

## 1. E-commerce order

An order with a free cancellation window, shared stock and a payment provider. Two machines share the `orders` row: `payment` on `paymentState` and `fulfillment` on `fulfillmentState`. The customer's PLACE starts both, and the payment's start takes the stock, so any code that places an order does.

The payment waits for the provider's authorisation and voids itself after 30 unpaid minutes. Once authorised, the customer has 30 minutes to cancel for free before it asks the provider to capture. A return refunds through the provider. The fulfillment packs, ships and delivers, and its guards read the payment's state on the same row: no packing inside the window, no shipping before capture.

It shows two machines on one row, `after` timers, guards that read a sibling's state, roles (`customer`, and `warehouse` from a roles claim), server events from the provider, effects that schedule actions, and links both ways. Cancelling and a declined capture tell the fulfillment with `rollback`, so a refusal fails the step. Expiry uses `ignore`, since a timer has no caller to hand a refusal to.

The library keeps no request receipts, so the app has its own provider inbox. `lib/webhooks.ts` records each provider event ID in the `providerEvents` table, drops a redelivery, and refuses an ID reused for another event.

Files: `convex/order/`: `states.ts`, `payment.ts`, `fulfillment.ts`, `stock.ts`, the endpoints in `orders.ts`, a stand-in provider in `provider.ts`, `order.test.ts` and `types.check.ts`.

## 2. SaaS subscription

One machine, `subscription`, on `subscriptions.state`. A 14-day trial turns active. A failed payment starts dunning: retries on days 1, 3 and 7 after the failure, then 3 days' grace, then canceled as unpaid. A renewal while it's owing makes it active again. The customer can change plan (prorated while active), pause until a date, resume early, or cancel.

It shows `after` and `at` timers (the retry, grace and resume times are fields in the state's data), stay-put transitions (a plan change keeps the trial's timer running), guarded alternatives, transitions shared across states by spreading a constant, and a record over every state (`hasAccess`), so a new state is a compile error until it's handled.

It uses the same provider inbox. Webhooks can also arrive out of order, so the row keeps `providerEventAt`, the time of the newest provider event applied, and a `newer` guard on every webhook-driven transition refuses an older one. The effects on those transitions move it on. `plan` is a plain field on the row, so the write guard doesn't cover it.

Files: `convex/subscription/`: `states.ts`, `subscription.ts`, the endpoints in `subscriptions.ts`, a stand-in provider in `provider.ts`, `subscription.test.ts` and `types.check.ts`.

## 3. Document approval

A document's `review` on `documents.state`, and one `approval` row per approver on `approvals.state`. The owner submits with a list of approvers, and SUBMIT `creates` an approval for each. Only the review can: an approval's start event comes from the review machine.

Each decision tells the review with a `rollback` link. The review approves once its guard finds every approval of the round approved, and rejects on the first rejection, reading the reason from the rejecting approval. It then closes the round's other approvals with one fan-out link under `ignore`. Those that already decided refuse, the rejection stands, and the refusals are recorded in the review's history. Resubmitting starts a new round.

An approval escalates after 48 hours without a decision (an `at` timer on `overdueAt`) and tells the owner. The owner or an admin can reassign it, which restarts the 48 hours.

It shows `creates`, fan-out links, a join guard over an index, a role that reads another row (`manager`), and an `at` timer that moves with its field.

Files: `convex/approval/`: `states.ts`, `review.ts`, `approval.ts`, the endpoints in `approvals.ts`, `approval.test.ts` and `types.check.ts`.

## 4. Support ticket

Three machines on one `tickets` row: the `lifecycle` that agents and customers move (open, waiting on the customer, on hold, solved, closed), and two SLA clocks, `firstResponse` and `resolution`, whose states don't follow the lifecycle's. The customer's OPEN starts all three, and each clock works out its due time from the priority. The resolution clock pauses while the ticket waits on the customer and starts again with what was left, including when a reply reopens a solved ticket. A solved ticket closes itself after 7 days.

The lifecycle tells the clocks what happened with links under `ignore`. A clock that has already been met or breached refuses, and the lifecycle's step stands. A bug in a clock fails the step all the same.

It shows three machines on one row, `at` and `after` timers, `ignore` links, roles (`customer`, `agent`), and `purge`, which is internal only and needs `force` while any machine on the row could still move.

Files: `convex/ticket/`: `states.ts`, `ticket.ts`, the endpoints in `tickets.ts`, `ticket.test.ts` and `types.check.ts`.

## 5. AI generation jobs

One machine, `job`, on `jobs.state`, for a queue that workers outside Convex drain. A worker claims a queued job (a server START, guarded so a user has at most 3 running), sends heartbeats, and reports success or failure. Each heartbeat stays put and moves the `deadline` field, and the STALLED timer at that field moves with it. A failure or a stall retries after 1, 4 and 16 seconds, and the fourth is final. Every report carries its run's `attempt`, so a worker that lost its job can't touch the next run. The owner can cancel until it finishes.

It shows server events from internal endpoints, a guard that counts other rows in the same transaction, a timer that moves with a field, a timer whose event picks between alternatives, and `history: false`, so heartbeats don't fill the history. It records nothing, and a refused timer goes to the logs.

Files: `convex/job/`: `states.ts`, `job.ts`, the endpoints in `jobs.ts`, `job.test.ts` and `types.check.ts`.

## Shared files

- `convex/convex.config.ts`: installs the package's `stateMachines` component.
- `convex/schema.ts`: every table, with a timers field (`stateTimers` or `<name>StateTimers`) beside each state field whose machine has timers.
- `convex/machines.ts`: the catalog of all nine machines, the delivery mutation for timers, and the operators' internal mutations (`failedTimers`, `rearmTimer`, `pruneHistory`).
- `convex/functions.ts`: the guarded `mutation` and `internalMutation` the app uses.
- `convex/lib/`: `auth.ts` (roles from the signed-in identity) and `webhooks.ts` (the provider inbox).
- Tests that cover several scenarios: `links.test.ts`, `transactions.test.ts`, `internal.test.ts`, `timers.test.ts`, `definitions.test.ts`, `inspect.test.ts` and `writeGuard.test.ts`, with their fixtures in `*.fixture.ts`. Each scenario's `types.check.ts`, and `catalog.types.check.ts`, are compile-time checks that only the typecheck runs.
