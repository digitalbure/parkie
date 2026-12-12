# Driver and vehicle registration

Design §4.1 (steps 3–8), §13.1 (`users`, `vehicles`) and the threat table ("identity check before notices route to
an account; one verified owner per plate"). Code: `functions/src/registration/`.

## What exists

| Callable                | Who                  | What                                                                                                                                |
| ----------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `registerDriverProfile` | any signed-in driver | Creates `users/{uid}` (phone from the verified token). Safe to repeat.                                                              |
| `updateDriverProfile`   | the driver           | Sets name and language (same limits as the client-write rule, so the flow does not depend on it).                                   |
| `requestIdentityCheck`  | the driver           | Moves `identityStatus` to `PENDING`. Needs a name on the profile (clients may set `name` and `language`; rules already allow that). |
| `addDriverVehicle`      | the driver           | Registers a plate. Starts `verified: false`.                                                                                        |
| `releaseDriverVehicle`  | the owner            | Removes the registration (car sold) and closes open claims on the plate.                                                            |
| `reviewDriverIdentity`  | platform reviewer    | Approves or rejects a `PENDING` identity, with a reason.                                                                            |
| `reviewDriverVehicle`   | platform reviewer    | Approves (owner must be `VERIFIED`) or rejects (removes the registration).                                                          |
| `reassignDriverVehicle` | platform reviewer    | Moves a plate to another account, unverified; closes open claims.                                                                   |
| `dismissPlateClaim`     | platform reviewer    | Closes a claim and leaves the plate where it is.                                                                                    |

A reviewer is a user whose token carries `platformRole` of `identityReviewer` or `superAdmin`. Operator staff roles do
not apply. There is no KYC vendor and no image handling: `identityRef` is an opaque reference a reviewer attaches. A
vendor plugs in later behind the same `decideIdentity` step.

## Rules this encodes

- **One owner per plate.** A second account adding a registered plate gets `PLATE_ALREADY_REGISTERED`, and a
  `plateClaims/{plate}_{claimantUid}` flag is written (once; a reviewer closing it lets it be raised again).
- **Notices route only to a verified vehicle.** `routedOwner()` is used by the enforcement `getVehicle` lookup (the
  `ownerUserId` stamped on a notice) and by the session owner stamp at payment confirmation. An unverified vehicle
  shows in the driver's account, but notices on that plate carry no owner. Because disputes need the registered owner
  on the notice, a dispute needs a verified owner. Notices already issued keep the owner they were stamped with.
- **Reassigning resets verification.** The new owner is unverified, so nothing routes until a reviewer approves them.
- **Identity gate for a second session** (design §4.1 step 8) is built and **off by default**:
  `platformSettings/identity.requireIdentityForSecondSession`. When on, a driver whose identity is not `VERIFIED` and
  who already has a started session cannot start another one. It is enforced twice: `createParkingCheckout` refuses
  early (`IDENTITY_REQUIRED`), and payment confirmation enforces it atomically. Two checkouts made before either
  payment confirms would both pass the first check, so at confirmation, inside the same transaction that starts the
  session, the driver's other confirmed start payments are read: if one exists, the payment is held as `REVIEW`
  (`IDENTITY_REQUIRED: second session before the identity check`) and no session starts. The money is held for a
  manual refund or release, like the other `REVIEW` cases. Extending a running session is not a second session.
- Every action writes an `auditLog` entry with `operatorId: "platform"`.

## Choices the design does not specify (flagged for the owner)

- **At most 10 vehicles per account** (`MAX_VEHICLES_PER_USER`). A proposal; change in one place.
- **Rejecting a vehicle deletes the registration** (the audit log keeps the reason) rather than keeping a rejected record.
- **Verifying a vehicle requires the owner's identity to be `VERIFIED` first.**
- Plate validation stays the lenient 2–8 letters/digits rule until real Fiji formats are supplied.

## Data

`users`: `identityStatus` (`UNVERIFIED | PENDING | VERIFIED | REJECTED`), `identityRef?`. `vehicles/{plate}`:
`ownerUserId`, `verified`, `verifiedAt?`, `verifiedBy?`, `make?`, `model?`, `colour?`. `plateClaims`: server-only,
reached by reviewers through functions. `platformSettings/identity`: server-only.

## Not built

Vendor KYC and images, the reviewer queue UI, driver notifications about decisions, RFID `tagIds`, the security
rule for reading `plateClaims` by a reviewer UI (platform staff reach data through audited functions for now).
