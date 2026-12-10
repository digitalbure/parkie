import {
  OPERATOR_ROLES,
  PLATFORM_ROLES,
  type Caller,
  type OperatorRole,
  type PlatformRole,
  type StaffClaims,
} from "./types";

/**
 * Who may manage whom (design §8 "Staff & devices", §15.2). Decisions confirmed with the product owner:
 *  - an operator Admin can invite, change and deactivate staff of any operator role;
 *  - a Supervisor can manage Officers only (invite, deactivate); they cannot change a role, since that
 *    is a grant of another role;
 *  - platform Ops and Super admin can invite the first operator Admin and nothing else;
 *  - nobody changes or deactivates themselves, and the last active Admin cannot be removed.
 */

export const isOperatorRole = (v: unknown): v is OperatorRole =>
  typeof v === "string" && (OPERATOR_ROLES as readonly string[]).includes(v);

export const isPlatformRole = (v: unknown): v is PlatformRole =>
  typeof v === "string" && (PLATFORM_ROLES as readonly string[]).includes(v);

/** The caller's operator-staff claims, or undefined if they are not (validly) operator staff. */
export function staffClaimsOf(caller: Caller): StaffClaims | undefined {
  if (typeof caller.operatorId !== "string" || caller.operatorId === "") return undefined;
  if (!isOperatorRole(caller.role)) return undefined;
  return { operatorId: caller.operatorId, role: caller.role };
}

export function platformRoleOf(caller: Caller): PlatformRole | undefined {
  return isPlatformRole(caller.platformRole) ? caller.platformRole : undefined;
}

/** Roles an operator staff member may invite or assign to others in their own operator. */
export function assignableRoles(role: OperatorRole): readonly OperatorRole[] {
  if (role === "admin") return OPERATOR_ROLES;
  if (role === "supervisor") return ["officer"];
  return [];
}

/** Roles whose holders this role may deactivate. */
export function manageableRoles(role: OperatorRole): readonly OperatorRole[] {
  return assignableRoles(role);
}

export type Decision = { allowed: true } | { allowed: false; reason: string; message: string };

const allow: Decision = { allowed: true };
const deny = (reason: string, message: string): Decision => ({ allowed: false, reason, message });

/** May `caller` invite someone to `role` at `operatorId`? */
export function canInvite(caller: Caller, operatorId: string, role: OperatorRole): Decision {
  const platform = platformRoleOf(caller);
  if (platform !== undefined && staffClaimsOf(caller) === undefined) {
    if ((platform === "superAdmin" || platform === "ops") && role === "admin") return allow;
    return deny(
      "PLATFORM_CAN_ONLY_INVITE_ADMIN",
      "platform staff can only invite an operator admin",
    );
  }
  const own = staffClaimsOf(caller);
  if (own === undefined) return deny("NOT_STAFF", "only operator or platform staff can invite");
  if (own.operatorId !== operatorId) return deny("OTHER_TENANT", "not your operator");
  if (!assignableRoles(own.role).includes(role)) {
    return deny("ROLE_NOT_ASSIGNABLE", `a ${own.role} cannot grant the ${role} role`);
  }
  return allow;
}

/** May `caller` change `target`'s role to `newRole`, or deactivate them (newRole undefined)? */
export function canManage(
  caller: Caller,
  target: { uid: string; operatorId: string; role: OperatorRole },
  newRole?: OperatorRole,
): Decision {
  const own = staffClaimsOf(caller);
  if (own === undefined) return deny("NOT_STAFF", "only operator staff manage staff");
  if (own.operatorId !== target.operatorId) return deny("OTHER_TENANT", "not your operator");
  if (caller.uid === target.uid) {
    return deny("SELF_CHANGE", "you cannot change or deactivate your own account");
  }
  if (!manageableRoles(own.role).includes(target.role)) {
    return deny("ROLE_NOT_MANAGEABLE", `a ${own.role} cannot manage a ${target.role}`);
  }
  if (newRole !== undefined && !assignableRoles(own.role).includes(newRole)) {
    return deny("ROLE_NOT_ASSIGNABLE", `a ${own.role} cannot grant the ${newRole} role`);
  }
  return allow;
}

/** Staff actions need a second factor when MFA enforcement is on (design §14: "email + multi-factor"). */
export function mfaSatisfied(caller: Caller, requireMfa: boolean): boolean {
  return !requireMfa || caller.secondFactor === true;
}

/** Normalises an email for matching invites. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function looksLikeEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** A change that would leave the operator with no active admin. */
export function leavesNoAdmin(
  target: { role: OperatorRole },
  newRole: OperatorRole | undefined,
  activeAdmins: number,
): boolean {
  const losesAdmin = target.role === "admin" && newRole !== "admin";
  return losesAdmin && activeAdmins <= 1;
}
