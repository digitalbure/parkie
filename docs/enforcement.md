# Enforcement: check a car, Book Now, first-offence warning

Code: `functions/src/enforcement/`. Design §7 (officer app), §10 (policy and edge cases), §13 (data model).
Rules live in plain functions that take ports; `firebase.ts` is the thin Firestore and callable layer.

## Callables

- `checkCarStatus` (officer, supervisor, admin): the status card for a confirmed plate. The server works the status
  out from times, not from stored flags (a session past its end is `EXPIRED` even if its tick has not run), and logs
  the scan (`scans/{operatorId}-{scanId}`, idempotent). Statuses so far: `VALID`, `EXPIRING`, `EXPIRED` (minutes
  overdue), `GRACE`, `NO_SESSION`, `UNREGISTERED_PLATE`. The card also lists the plate's notices from the last 90 days.
- `issueParkingNotice` (same roles): Book Now, or a first-offence warning with `kind: "WARNING"`. The officer app
  collects evidence on the phone; the server decides.

## What `issueNotice` checks

Caller is field staff of the zone's operator (another operator's zone looks like it does not exist) · the operator has
the `core` module (billing state never blocks it) · the draft's shape: ≥ 2 distinct photo paths under
`evidence/<operatorId>/` (max 10, no traversal), confirmed plate, GPS, device, note ≤ 500 characters · every photo path must be an object that is really in Cloud Storage (`EVIDENCE_NOT_UPLOADED` otherwise; the upload path and Storage rules are not built yet, so until then no notice can be issued outside tests) · the car has no
paid session and no running delayed booking · the policy in force at the server's receipt time allows Book Now and
knows the offence code (amount comes from the code, never the client) · first-offence warning rules · the overstay
is not already covered (duplicate, from any officer). Then the notice is written with the policy version applied.

Atomically in one transaction: the notice (or warning), its overstay key (`noticeKeys`, create-only, so two officers
racing cannot both win), the per-operator number (`noticeCounters`) and the `auditLog` entry. With the first-offence rule on, the plate's history is read again inside that transaction (and a per-plate marker, `plateOffenceMarks`, makes concurrent issues for one plate contend), so two officers in different zones cannot both record a "first" offence; the loser is refused with `WARNING_NOT_ALLOWED` or `FIRST_OFFENCE_WARNING`.

## Decisions confirmed with the product owner

- **Server receipt time decides** whether the driver paid first. The device's capture time is kept as evidence only.
  A driver who pays between capture and sync is not noticed (`SESSION_VALID`).
- **Notice numbers:** `PREFIX-YYYY-000123`, per operator and Fiji year, gap-free, allocated with the notice.
  Prefix from `operators/{id}.noticePrefix` (A–Z, 0–9, max 8), else the first four letters/digits of the operator id.
- **Overstay key:** an expired session's id; with no session, `day-<Fiji date>` (one notice per plate and zone a day).
- Scope of this slice: check a car and Book Now only.

## Interpretations to confirm

- An expired session counts as the overstay for 24 hours after its end; later the car is `NO_SESSION`.
- A warning and a notice for the same overstay are duplicates; a warning counts as a prior offence (domain rule).
- A retry of a stored draft returns the stored record even if things changed since; a draft id cannot be reused for
  another plate, zone, kind or officer.
- `GRACE` (delayed booking) blocks Book Now with `DELAYED_BOOKING_OPEN` only while its window is open; once `graceEndsAt` has passed (the tick has not run yet) the session counts as lapsed; the delayed-booking flow itself is not built.
- Roles that may check and issue: officer, supervisor, admin (design §8 matrix). Finance and viewer cannot.

## Not done yet

Delayed Booking and the revisit list · `PERMIT/EXEMPT` and `FLAGGED` statuses · penalty payment, "pay parking + admin
fee after booking", escalation and referral ticks, disputes and waivers (the notice state machine has them) ·
voiding an open notice when a payment confirms (`PAYMENT_FOUND_BEFORE_NOTICE`; today only the check at issue time) ·
notification to the driver · evidence photo upload and Storage rules · a permanent emulator test for the adapters
(checked once, including concurrent issue and the duplicate race).

## For PR #19 (rules and data model)

New server-only collections `warnings`, `noticeKeys`, `noticeCounters`, `plateOffenceMarks`; optional `operators.noticePrefix`; notices carry
`ownerUserId` and `kind`. `scans` are now also written by the server. The sessions lookup needs the composite index
added to `firestore.indexes.json` (operatorId, zoneId, plate, endAt desc).
