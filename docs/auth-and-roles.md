# Auth and roles service

Backend task 3 of Phase 0 (design §3, §8, §14, §15.2). Code: `functions/src/auth/`. The pure rules
(`policy.ts`) and use cases (`service.ts`) have no Firebase imports and are unit-tested against in-memory
ports; `firebase.ts` holds the Admin SDK adapters and the callables.

## Identity and claims

- Drivers: Firebase Auth phone one-time code; no claims.
- Operator staff: email sign-in; claims `{ operatorId, role }` with role ∈ admin, supervisor, officer, finance,
  viewer. **One operator per user.** The claims are what `firestore.rules` checks.
- Platform staff: claim `{ platformRole }`. Creating platform staff and the super-admin hardware-key rule are
  not part of this slice (see below).

## Callables (region `australia-southeast1`)

| Function | Who | What |
| --- | --- | --- |
| `inviteStaffMember` | operator admin (any role), supervisor (officers only), platform ops / super admin (operator admin only) | Creates a single-use invite, valid 7 days |
| `revokeStaffInvite` | anyone who could have sent that invite | Revokes a pending invite |
| `acceptStaffInvite` | the invitee, signed in with a verified email matching the invite | Creates `staff/{uid}`, sets claims, consumes the invite. Idempotent for the same user |
| `changeStaffRole` | operator admin | Changes a role; claims updated and sessions revoked |
| `deactivateStaffMember` | operator admin (anyone), supervisor (officers only) | Disables the member, clears claims, revokes sessions |

Rules enforced in code: nobody changes or deactivates themselves; the last active admin cannot be demoted or
removed (checked inside the Firestore transaction); role changes and deactivation need a reason; one operator
per user; every action is written to `auditLog` (who, what, before/after, reason). Staff actions need a second
factor when `requireMfa` is on (always, except in the local emulator).

Order of effects is chosen for safety: for deactivation the staff record changes first (it feeds the last-admin
guard), then claims are cleared and sessions revoked; a retry on an already-disabled member finishes the job.
Claim changes only reach a client after its ID token refreshes, hence the session revocation.

## Data (server-only; no client rules, the catch-all denies them)

- `staff/{uid}`: `{ uid, operatorId, role, email, status: active|disabled, invitedBy, createdAt, updatedAt }`
- `staffInvites/{id}`: `{ id, operatorId, role, email, status: pending|accepted|revoked, invitedBy, createdAt, expiresAt, acceptedBy? }`
- `auditLog/{auto}`: `{ operatorId, actorUid, action, targetUid?, details, reason?, at }`, append-only.

`staff/{uid}` is readable by the member and by admin/supervisor under the rules in `docs/data-model.md`.

## Decisions confirmed with the product owner

1. Admin manages all operator roles; Supervisor manages officers only (invite, deactivate; no role changes).
2. Invites are documents plus an email sign-in link, single use, 7 days.
3. Staff MFA is enforced in code; enabling Identity Platform MFA is left to the product owner.

## Assumptions to confirm

- Platform Ops / Super admin can invite only an operator's first admin; they cannot change or deactivate staff.
- An invite email that is still pending blocks a second invite to the same address until it expires or is revoked.
- Re-inviting a deactivated member re-activates them with the new role.
- A role-change request with the member's current role is accepted and re-syncs claims and sessions from the stored record, so a retry can finish a change whose claim update failed.

## Not done yet

- **Email delivery:** no sender is configured (adding a vendor needs sign-off). The mailer port logs a warning;
  the invite can be handed over out of band. Needs a decision on the email provider.
- **Platform staff management** and the super-admin rule (two people, hardware key).
- **Driver sign-up profile** (`users/{uid}` creation on first sign-in) and device registration/revocation.
- A permanent emulator test for the Firebase adapters. They were checked once against the Auth and Firestore
  emulators (invite, accept, role change, last-admin guard, deactivate, audit); wiring that into CI waits for the
  emulator test tooling in the Firestore rules PR.
