# Checkout, payment confirmation and session jobs

Backend task 3 (design §10.1, §11, §12 "Pay" flow, §13.1). Code: `functions/src/payments/`. The use cases
(`checkout.ts`, `confirm.ts`, `ticks.ts`) take ports and are unit-tested with in-memory fakes; `firebase.ts`
holds the Firestore, Cloud Tasks and HTTP wiring. Builds on the domain core (pricing, session state machine,
policy), so this branch is stacked on `feat/domain-core`.

## Flow

1. `createParkingCheckout` (callable, signed-in driver): validates the plate, zone and duration; checks the
   operator's `core` module (fails closed if entitlements are missing; billing state never blocks it); picks the
   rate table version in force; **prices on the server** (the request carries no amount); records
   `payments/{orderId}` as `PENDING`; asks the provider for a checkout. `orderId` is a client-generated key, so a
   retried request returns the same order. The provider's checkout (reference and URL) is stored with the order, so a retry returns it without a second provider call; if the first attempt died before the provider answered, the retry asks the provider again (keyed by `orderId`).
2. The provider calls `paymentCallback` (HTTP). The signature is verified before anything in the body is read.
3. `confirmPayment` is idempotent on `orderId`. On success it atomically marks the payment `CONFIRMED` and creates
   `sessions/{orderId}` (the session id is the order id, so a replay cannot create a second one), `ACTIVE` through
   the session state machine, then schedules the session's jobs. Amount mismatch: the payment is held as `REVIEW`
   (reason `AMOUNT_MISMATCH`; only from `PENDING`/`FAILED`, so a concurrent confirmation is never overwritten) and nothing starts. Jobs are scheduled with the policy version stored on the session, even on a replay after a policy change. A failure callback never undoes a confirmed payment; a late
   success after a failure still starts the session.
4. `sessionJobs` (Cloud Tasks target) runs the reminder and the `EXPIRING` / `EXPIRED` ticks through the state
   machine's `TICK`. A late or repeated task is harmless, and a session that has ended or moved on is left alone.

## Decisions confirmed with the product owner

- **Price is fixed at checkout; paid time starts when payment is confirmed** and runs for the quoted duration.
  A slow callback never costs the driver paid minutes, and a late confirmation is honoured if the amount matches.
- **Any signed-in driver may pay for any valid plate.** The payment records the payer (`ownerUserId`); the
  session is stamped with the vehicle's registered owner (`null` if unregistered) and the payer (`payerUid`).

- **Extending prices the added time as its own stay, starting where the paid time ends** (rate table in force now).
  The extra time gets no second free period and no second minimum charge. The whole stay is held to the table's
  maximum stay.
- **Ending early refunds whole unused units only.** Refund = amount paid minus the price of the time used, where
  every started billing unit counts as used; never more than was paid. The time used is priced **per paid piece**
  (the first stay from its start, each extension from the end it was priced from), so a unit an extension has
  already started is not refunded. It is offered only when the operator's
  policy sets `refundOnEarlyEnd` (new, versioned, default off; policies stored before it existed read as off).
  Manual Finance/Admin refunds and a two-person approval threshold are a later slice.

## Extend and end early

- `extendParkingSession` (callable): validates, prices on the server, records a `PENDING` payment of kind `EXTEND`
  with `targetSessionId`, asks the provider for a checkout. The end only moves when the callback confirms it
  (`confirmAndExtend`, one transaction): same session id, end = old end + added time, `amountCents` and
  `paymentIds` grow, `EXPIRING` goes back to `ACTIVE`. New jobs are scheduled for the new end. If the session ran
  out before the money arrived, or its end moved on since the quote (another extension was confirmed first, so the
  tariff for these minutes may differ), the payment is held as `REVIEW` (`SESSION_NOT_EXTENDABLE`) for a manual
  refund. Each extension payment stores `quotedStartAt`, the end it was priced from.
- Jobs carry the `endAt` they were scheduled for. A reminder for an end that has since been extended is dropped,
  and a tick's write is compare-and-set on status **and** end, so a late tick cannot undo an extension.
- `endParkingSessionEarly` (callable): the driver who paid, `ACTIVE` sessions only (the state machine). In one
  transaction it sets the session `ENDED`, creates `refunds/{sessionId}-early-{paymentId}` records (one per paying
  payment, each capped at its own amount) and appends an `auditLog` entry. Then it
  calls the provider, idempotent on the refund id. If the provider is down the refund stays `PENDING`; repeating the
  call finishes it without a second refund.
- `refunds` is a server-only collection (no client rules), like `auditLog`.

## Interpretations to confirm

- A stay that costs nothing (inside the free period) is refused with `NOTHING_TO_PAY`.
- A plate with an `ACTIVE` or `EXPIRING` session in the zone cannot start a second one (`SESSION_ALREADY_ACTIVE`);
  extending is a separate flow. The check is not atomic with the payment, so two simultaneous checkouts for the
  same plate can both succeed; the second would then have to be treated as an extension.
- The session records the policy version in force at confirmation; the rate table version is the one quoted.
- Ending early is offered to the paying driver only (the refund goes to their payment method), not the vehicle owner.
- Daily caps apply per priced piece, so a stay extended across a capped day can pay the cap once per piece; the
  refund is computed on the whole stay as one, so it is conservative toward the operator only when the cap bites.
- A session in `EXPIRING` cannot be ended early (the state machine allows it from `ACTIVE` only).
- Reminder jobs are scheduled but only log: there is no notification channel (FCM/SMS) yet.

## Provider

No payment vendor is chosen or added. `sandbox-provider.ts` simulates one: callbacks are HMAC-SHA256 signed with
`PAYMENT_SANDBOX_SECRET` over the raw body (header `x-parkie-signature`). The callback endpoint answers 503 unless
`PAYMENT_PROVIDER=sandbox`, so a production project cannot be paid with it by accident. M-PAiSA, MyCash and the
card gateway slot in behind the same `provider` port once accounts exist.

## For the Firestore rules (PR #19)

A visitor who pays for a plate that is not registered to them cannot read the resulting session under the current
rules (they match on `ownerUserId`). Sessions should also be readable by `payerUid`. This is a one-line addition
to the `sessions` read rule and is not made here because that file belongs to the rules PR.

## Not done yet

Manual (Finance/Admin) refunds and approvals, a provider-declined refund state, delayed-booking payment from
GRACE, nightly reconciliation, per-provider fee records beyond `feesCents`, and a permanent emulator test for the adapters (checked
once against the Firestore emulator, including two concurrent callbacks producing one session).
