# Firestore data model and access rules

Source of truth for `firestore.rules`. Spec: design §13 (data model, threat table). Rules are tested against the
emulator in `functions/rules-test/` (`cd functions && npm run test:rules`).

## Principles

- **Tenant isolation.** Every operational record carries `operatorId`. Staff access is decided from custom claims
  and compared with that field. A staff query must filter on their own `operatorId`.
- **Server-side writes.** Money, enforcement, identity, configuration and entitlements are written only by Cloud
  Functions (Admin SDK bypasses rules). Clients are denied by default; the exceptions are listed below.
- **Entitlements gate reads** of paid modules in rules as well as in functions. A missing `entitlements/{op}` doc
  fails closed for module-gated data.
- **Billing never stops field work.** Officer scans and booking requests are allowed even when the operator is past
  the non-payment grace period (`adminReadOnly`). Gate logic is not affected by rules at all.
- **Platform staff have no direct access.** They work through audited Cloud Functions.

## Claims

| Who | Claims |
| --- | --- |
| Operator staff (one operator per user) | `{ operatorId, role }`, role ∈ `admin`, `supervisor`, `officer`, `finance`, `viewer` |
| Platform staff | `{ platformRole }` (ops, support, identity, finance, auditor, ...). Unused by rules. |
| Drivers | no claims; identified by `request.auth.uid` |

Claims change only after the user's ID token refreshes, so role removal is not instant (force a refresh or
revoke tokens in the function that changes a role).

## Collections

| Collection | Doc id | Read | Client write |
| --- | --- | --- | --- |
| `operators` | operatorId | admin, finance | none |
| `operatorProfiles` | operatorId | any signed-in if `status == active`; own staff always | none |
| `carParks`, `zones` | auto | signed-in if `published`; own staff (any role) otherwise | none |
| `rateTables` | auto | admin, supervisor, officer, viewer | none |
| `policies`, `permits` | auto | admin, supervisor, officer | none |
| `staff` | uid | self, admin, supervisor | none |
| `devices` | auto | own officer, admin, supervisor | none |
| `plans` | planId | signed-in staff | none |
| `subscriptions` | operatorId | admin, finance | none |
| `entitlements` | operatorId | any staff of the operator | none |
| `sessions` | orderId of the starting payment | owner (`ownerUserId`), payer (`payerUid`), admin, supervisor, officer, finance | none |
| `payments` | orderId | owner, admin, supervisor, finance | none |
| `delayedBookings` | auto | admin, supervisor, officer, and module `advancedEnforcement` | none |
| `notices` | auto | owner, admin, supervisor, officer, finance | none |
| `disputes` | auto | owner, admin, supervisor | none |
| `settlements` | auto | admin, finance | none |
| `dashboardStats` | auto | admin, supervisor, finance, viewer | none |
| `auditLog` | auto | admin | none (append-only, server) |
| `tags` | tag id | admin, supervisor, officer, and module `rfid` | none |
| `vehicles` | normalised plate | owner only | none |
| `users` | uid | self | update own `name` and `language` only |
| `scans` | auto | own officer, admin, supervisor | **create only**, officer, see below |
| `bookingRequests` | client-generated id | own officer, admin, supervisor | **create only**, officer, see below |

Anything not listed is denied (catch-all).

### Additions beyond design §13.1

`operatorProfiles` (public projection so drivers can find operators without reading `operators`), `entitlements`,
`subscriptions`, `plans` (ADR 0004), `dashboardStats` (aggregates for the viewer role), and `bookingRequests` (the
officer's offline queue for Book Now / Delayed Booking, i.e. the spec's "notice draft queue"; the server turns each
request into a session or notice).

### Driver access

The server stamps `ownerUserId` on sessions, payments, notices and disputes (null while the plate is not registered
to anyone). Drivers read only documents where `ownerUserId == auth.uid`; list queries must include that filter.
Sessions also carry `payerUid` (any signed-in driver can pay for any plate), so the payer can read the session they
started even when the plate is registered to someone else or to no one; list with `where payerUid == auth.uid`.

### Client write exceptions

- `users/{uid}`: the owner may update `name` and `language` (strings, bounded length). Nothing else.
- `scans`: an officer may create a scan with `operatorId` equal to their own claim, `officerId == auth.uid`,
  `createdAt == request.time`, and only the allowed fields. Never updated or deleted.
- `bookingRequests`: an officer may create a request with `kind` `bookNow` or `delayedBooking`, at least 2 photos,
  `plateConfirmed == true`, `createdAt == request.time`, no status or amount fields. `delayedBooking` also needs the
  `advancedEnforcement` module. Never updated or deleted, so a retried upload with the same id cannot overwrite.

## Open points and limitations

- Vehicle make/colour for the officer status card must be denormalised onto the session or a snapshot, since
  `vehicles` is owner-only.
- Drivers cannot read `permits`; the server reports permit status through session data.
- Passes, tenants, delivery bookings and fleets (Phase 8) are not modelled yet and are denied.
- Officers read operator-wide sessions, notices and permits (needed for offline status lookups) and filter on the
  client; narrowing by zone assignment is a later hardening step.
- `firestore.indexes.json` stays empty until the first backend queries exist.
