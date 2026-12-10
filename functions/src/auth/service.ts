import {
  canInvite,
  canManage,
  looksLikeEmail,
  mfaSatisfied,
  isOperatorRole,
  normaliseEmail,
} from "./policy";
import {
  fail,
  type Failure,
  type Caller,
  type OperatorRole,
  type Result,
  type StaffClaims,
  type StaffInvite,
  type StaffRecord,
} from "./types";

/** Invites expire after 7 days (single use). */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuditEntry {
  operatorId: string;
  actorUid: string;
  action:
    | "staff.invite"
    | "staff.inviteRevoked"
    | "staff.accept"
    | "staff.roleChange"
    | "staff.deactivate";
  targetUid?: string;
  details: Record<string, string | number | null>;
  reason?: string;
  at: number;
}

export type StaffPatch = { role?: OperatorRole; status?: "active" | "disabled" };

/** Everything the service needs from the outside world. Adapters live in `firebase.ts`. */
export interface AuthPorts {
  now(): number;
  newId(): string;
  /** Require a second factor for staff actions (design §14). Off only in the emulator. */
  requireMfa: boolean;
  directory: {
    /** Sets the user's custom claims; `null` removes staff access entirely. */
    setStaffClaims(uid: string, claims: StaffClaims | null): Promise<void>;
    /** Forces the user's refresh tokens to be re-issued so claim changes bite promptly. */
    revokeSessions(uid: string): Promise<void>;
  };
  store: {
    getStaff(uid: string): Promise<StaffRecord | undefined>;
    getInvite(id: string): Promise<StaffInvite | undefined>;
    findPendingInvite(operatorId: string, email: string): Promise<StaffInvite | undefined>;
    putInvite(invite: StaffInvite): Promise<void>;
    updateInvite(id: string, patch: Partial<Pick<StaffInvite, "status">>): Promise<void>;
    /**
     * Atomic: marks the invite accepted by `staff.uid` and writes the staff record, but only if the
     * invite is still pending. Returns false if it no longer is.
     */
    acceptInvite(inviteId: string, staff: StaffRecord): Promise<boolean>;
    /**
     * Atomic: applies the patch unless it would leave the operator with no active admin.
     * Returns the updated record, or why not.
     */
    changeStaff(
      uid: string,
      patch: StaffPatch,
      now: number,
    ): Promise<StaffRecord | "NOT_FOUND" | "LAST_ADMIN">;
  };
  /** Append-only. */
  audit: { append(entry: AuditEntry): Promise<void> };
  /** Delivery of the invite (email sign-in link). Stubbed until a sender is chosen. */
  mailer: { sendStaffInvite(invite: StaffInvite): Promise<void> };
}

const needMfa = (caller: Caller, p: AuthPorts): Failure | undefined =>
  mfaSatisfied(caller, p.requireMfa)
    ? undefined
    : fail("PERMISSION_DENIED", "MFA_REQUIRED", "sign in with your second factor to do this");

const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.trim() !== "";

/** Operator staff or platform Ops can invite; the policy decides which role. */
export async function inviteStaff(
  p: AuthPorts,
  caller: Caller,
  input: { operatorId: string; email: string; role: string },
): Promise<Result<{ invite: StaffInvite }>> {
  const mfa = needMfa(caller, p);
  if (mfa) return mfa;
  if (!nonEmpty(input.operatorId))
    return fail("INVALID_ARGUMENT", "OPERATOR_REQUIRED", "operatorId is required");
  if (!isOperatorRole(input.role)) return fail("INVALID_ARGUMENT", "UNKNOWN_ROLE", "unknown role");
  const email = normaliseEmail(String(input.email ?? ""));
  if (!looksLikeEmail(email))
    return fail("INVALID_ARGUMENT", "INVALID_EMAIL", "a valid email is required");

  const d = canInvite(caller, input.operatorId, input.role);
  if (!d.allowed) return fail("PERMISSION_DENIED", d.reason, d.message);

  const now = p.now();
  const open = await p.store.findPendingInvite(input.operatorId, email);
  if (open && open.expiresAt >= now) {
    return fail("ALREADY_EXISTS", "INVITE_PENDING", "this email already has an open invite");
  }
  const invite: StaffInvite = {
    id: p.newId(),
    operatorId: input.operatorId,
    role: input.role,
    email,
    status: "pending",
    invitedBy: caller.uid,
    createdAt: now,
    expiresAt: now + INVITE_TTL_MS,
  };
  await p.store.putInvite(invite);
  await p.mailer.sendStaffInvite(invite);
  await p.audit.append({
    operatorId: invite.operatorId,
    actorUid: caller.uid,
    action: "staff.invite",
    details: { inviteId: invite.id, email, role: invite.role },
    at: now,
  });
  return { ok: true, invite };
}

export async function revokeInvite(
  p: AuthPorts,
  caller: Caller,
  input: { inviteId: string },
): Promise<Result<object>> {
  const mfa = needMfa(caller, p);
  if (mfa) return mfa;
  const invite = await p.store.getInvite(String(input.inviteId ?? ""));
  if (!invite) return fail("NOT_FOUND", "INVITE_NOT_FOUND", "no such invite");
  const d = canInvite(caller, invite.operatorId, invite.role);
  if (!d.allowed) return fail("PERMISSION_DENIED", d.reason, d.message);
  if (invite.status !== "pending") {
    return fail("FAILED_PRECONDITION", "INVITE_NOT_PENDING", `the invite is ${invite.status}`);
  }
  await p.store.updateInvite(invite.id, { status: "revoked" });
  await p.audit.append({
    operatorId: invite.operatorId,
    actorUid: caller.uid,
    action: "staff.inviteRevoked",
    details: { inviteId: invite.id, email: invite.email },
    at: p.now(),
  });
  return { ok: true };
}

/**
 * The invitee, signed in with the emailed link, claims their invite. Idempotent: a retry by the same
 * user re-applies the claims (a previous attempt may have failed after the invite was consumed).
 */
export async function acceptInvite(
  p: AuthPorts,
  caller: Caller,
  input: { inviteId: string },
): Promise<Result<{ claims: StaffClaims }>> {
  if (!nonEmpty(caller.uid)) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  if (caller.emailVerified !== true || !nonEmpty(caller.email)) {
    return fail("PERMISSION_DENIED", "EMAIL_NOT_VERIFIED", "a verified email is required");
  }
  const invite = await p.store.getInvite(String(input.inviteId ?? ""));
  // Same answer for "no such invite" and "not your invite": do not reveal which invites exist.
  if (!invite || invite.email !== normaliseEmail(caller.email)) {
    return fail("NOT_FOUND", "INVITE_NOT_FOUND", "no such invite for this account");
  }
  const now = p.now();

  if (invite.status === "accepted" && invite.acceptedBy === caller.uid) {
    const staff = await p.store.getStaff(caller.uid);
    if (staff && staff.status === "active") {
      const claims = { operatorId: staff.operatorId, role: staff.role };
      await p.directory.setStaffClaims(caller.uid, claims);
      return { ok: true, claims };
    }
  }
  if (invite.status !== "pending") {
    return fail("FAILED_PRECONDITION", "INVITE_NOT_PENDING", `the invite is ${invite.status}`);
  }
  if (now > invite.expiresAt) {
    return fail(
      "FAILED_PRECONDITION",
      "INVITE_EXPIRED",
      "the invite has expired; ask for a new one",
    );
  }
  const existing = await p.store.getStaff(caller.uid);
  if (existing && existing.status === "active") {
    return fail(
      "FAILED_PRECONDITION",
      "ALREADY_STAFF",
      "this account is already staff at an operator",
    );
  }

  const staff: StaffRecord = {
    uid: caller.uid,
    operatorId: invite.operatorId,
    role: invite.role,
    email: invite.email,
    status: "active",
    invitedBy: invite.invitedBy,
    createdAt: now,
    updatedAt: now,
  };
  if (!(await p.store.acceptInvite(invite.id, staff))) {
    return fail("FAILED_PRECONDITION", "INVITE_NOT_PENDING", "the invite was already used");
  }
  const claims: StaffClaims = { operatorId: staff.operatorId, role: staff.role };
  await p.directory.setStaffClaims(caller.uid, claims);
  await p.audit.append({
    operatorId: staff.operatorId,
    actorUid: caller.uid,
    action: "staff.accept",
    targetUid: caller.uid,
    details: { inviteId: invite.id, role: staff.role },
    at: now,
  });
  return { ok: true, claims };
}

export async function changeRole(
  p: AuthPorts,
  caller: Caller,
  input: { uid: string; role: string; reason: string },
): Promise<Result<{ staff: StaffRecord }>> {
  const mfa = needMfa(caller, p);
  if (mfa) return mfa;
  if (!isOperatorRole(input.role)) return fail("INVALID_ARGUMENT", "UNKNOWN_ROLE", "unknown role");
  if (!nonEmpty(input.reason))
    return fail("INVALID_ARGUMENT", "REASON_REQUIRED", "a reason is required");
  const target = await p.store.getStaff(String(input.uid ?? ""));
  if (!target || target.status !== "active")
    return fail("NOT_FOUND", "STAFF_NOT_FOUND", "no such active staff member");
  const d = canManage(caller, target, input.role);
  if (!d.allowed) return fail("PERMISSION_DENIED", d.reason, d.message);
  // A same-role request is deliberately allowed: it is how a retry finishes a change whose claim sync or
  // session revocation failed after the record was saved (the claims would otherwise stay stale).
  // The store write is idempotent, and the claims always come from the stored record, never from the request.
  const updated = await p.store.changeStaff(target.uid, { role: input.role }, p.now());
  if (updated === "NOT_FOUND")
    return fail("NOT_FOUND", "STAFF_NOT_FOUND", "no such active staff member");
  if (updated === "LAST_ADMIN") {
    return fail(
      "FAILED_PRECONDITION",
      "LAST_ADMIN",
      "an operator must keep at least one active admin",
    );
  }
  await p.directory.setStaffClaims(target.uid, {
    operatorId: updated.operatorId,
    role: updated.role,
  });
  await p.directory.revokeSessions(target.uid);
  await p.audit.append({
    operatorId: updated.operatorId,
    actorUid: caller.uid,
    action: "staff.roleChange",
    targetUid: target.uid,
    details: { from: target.role, to: updated.role },
    reason: input.reason.trim(),
    at: p.now(),
  });
  return { ok: true, staff: updated };
}

/** Removes all staff access at once: claims cleared and sessions revoked before anything else. */
export async function deactivateStaff(
  p: AuthPorts,
  caller: Caller,
  input: { uid: string; reason: string },
): Promise<Result<{ staff: StaffRecord }>> {
  const mfa = needMfa(caller, p);
  if (mfa) return mfa;
  if (!nonEmpty(input.reason))
    return fail("INVALID_ARGUMENT", "REASON_REQUIRED", "a reason is required");
  const target = await p.store.getStaff(String(input.uid ?? ""));
  if (!target) return fail("NOT_FOUND", "STAFF_NOT_FOUND", "no such staff member");
  const d = canManage(caller, target);
  if (!d.allowed) return fail("PERMISSION_DENIED", d.reason, d.message);

  // The staff record is the source for the last-admin guard, so it changes first. If the later steps
  // fail the member is already disabled, and a retry (target already disabled) finishes the job:
  // clearing claims and revoking sessions are idempotent.
  let updated: StaffRecord = target;
  if (target.status === "active") {
    const r = await p.store.changeStaff(target.uid, { status: "disabled" }, p.now());
    if (r === "NOT_FOUND") return fail("NOT_FOUND", "STAFF_NOT_FOUND", "no such staff member");
    if (r === "LAST_ADMIN") {
      return fail(
        "FAILED_PRECONDITION",
        "LAST_ADMIN",
        "an operator must keep at least one active admin",
      );
    }
    updated = r;
  }
  await p.directory.setStaffClaims(target.uid, null);
  await p.directory.revokeSessions(target.uid);
  await p.audit.append({
    operatorId: updated.operatorId,
    actorUid: caller.uid,
    action: "staff.deactivate",
    targetUid: target.uid,
    details: { role: target.role },
    reason: input.reason.trim(),
    at: p.now(),
  });
  return { ok: true, staff: updated };
}
