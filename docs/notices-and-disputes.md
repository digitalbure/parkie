# Paying and disputing a notice

Code: `functions/src/notices/`. Design: §10.2 (notice states), §10.3 (parameters), §18.2 (disputes). The notice state
machine (`domain/notice-state.ts`) decides every status change; this slice adds the services around it. All of it runs
server-side. The driver sends no amount and never sets a status.

## Pay the penalty (`payParkingNotice`)

1. The driver app sends `{ orderId, noticeId }` (the orderId is a client UUID, the idempotency key).
2. The server loads the notice and the policy version stored on it, advances it to the server's clock (so an
   escalated notice is quoted at the escalated amount) and refuses anything that is not `ISSUED` or `ESCALATED`:
   `NOTICE_DISPUTED`, `NOTICE_REFERRED`, `NOTICE_ALREADY_PAID`, `NOTICE_NOT_PAYABLE`.
3. It stores a `PENDING` payment in `noticePayments/{orderId}` and asks the provider for a checkout. A retry with the
   same orderId returns the same order; another driver or another notice with that orderId is `ORDER_ID_IN_USE`. An
   orderId is one payment across session payments and notice payments.
4. The provider callback (`paymentCallback`, same URL as session payments) looks the order up as a session payment
   first, then as a notice payment. For a notice payment, in one transaction: the payment becomes `CONFIRMED`, the
   notice becomes `PAID` (`paymentId`, `paidAt`, a timeline entry) and an `auditLog` entry is written. A replay returns
   `ALREADY_CONFIRMED` and writes nothing.

Money that cannot be applied is never dropped: it is held as `REVIEW` with a reason for a manual refund (a later slice):
the amount differs from the quote (`AMOUNT_MISMATCH`), the notice was disputed, waived, cancelled or paid by someone
else since the quote (`NOTICE_NOT_PAYABLE: <reason>`), or the amount owed changed since the quote (`AMOUNT_CHANGED`).
If no policy is in force the callback fails (non-2xx) so the provider retries.

## Dispute (`disputeParkingNotice`)

Only the plate's registered owner (`notice.ownerUserId`) can dispute, within the dispute window (14 days from issue by
default). A notice with no registered owner answers `NO_REGISTERED_OWNER` (use an agent or the support line, §4.4); any
other driver gets `NOTICE_NOT_FOUND`. The request carries `reason` (10–2000 characters) and up to five `attachments`:
Storage paths under `disputes/<operatorId>/<noticeId>/`, each of which must be an uploaded object
(`ATTACHMENT_NOT_UPLOADED` otherwise). Filing moves the notice to `DISPUTED` (the payment clock stops), creates
`disputes/{noticeId}` with `status: OPEN` and a `decisionDueAt`, and audits it, all in one transaction.

## Decide (`decideNoticeDispute`)

A supervisor or admin of the notice's operator sends `{ noticeId, decision: "UPHELD" | "REJECTED", reason }`; the
reason is required. `UPHELD` cancels the notice. `REJECTED` returns it to `ISSUED` with the time the dispute was open
added to the due, escalation and referral dates (no escalation during a dispute). The decision, who made it and when are
stored on the dispute, and an audit entry is written. A dispute is decided once. Another operator's staff get
`DISPUTE_NOT_FOUND`.

## Decisions confirmed with the product owner

- This slice covers paying the penalty and disputes. "Pay parking + admin fee after booking" is a later slice: the doc
  does not say how the parking amount is priced.
- Anyone signed in can pay any notice; only the registered owner can dispute.
- `decisionDueAt` is ten Monday-to-Friday days after filing, to the end of that Fiji day, with no public holidays yet.
  Nothing happens automatically when it passes; the queue flags it.
- Dispute attachments follow the evidence-photo rule (existing Storage objects only).

## Interpretations to confirm

- **Price fixed at checkout.** A payment is judged as the notice stood when the driver was quoted, the same rule as
  session checkout. A driver who starts paying a minute before the escalation date and whose callback lands after it
  still pays the lower amount.
- **One dispute per notice.** The dispute id is the notice id, so a rejected dispute leads to payment (§18.2 step 3),
  not a second dispute. A retry of a filed dispute returns the stored one.
- Paying a notice that is `DISPUTED` is refused; once the dispute is decided it can be paid.
- A notice referred for collection cannot be paid in the app.

## Not done yet

Notification to the driver (needs a vendor) · pay parking + admin fee after booking · escalation and referral ticks
(escalation is applied from the clock when read, not stored) · waivers and manual refunds, including refunding money
held in `REVIEW` · voiding an open notice when a session payment confirms later · evidence and dispute attachment
upload and Storage rules · a permanent emulator test for the adapters (checked once: concurrent callbacks pay once,
a payment racing a dispute leaves one consistent outcome, concurrent decisions give one winner).

## For PR #19 (rules and data model)

New server-only collections `noticePayments` (readable by `ownerUserId`) and `disputes` (readable by `ownerUserId` and
operator managers); notices gain `paymentId` and `paidAt`.
