/**
 * Auth and roles: shared types. Pure TypeScript (no Firebase imports) so the policy and service
 * can be tested without an emulator. Design §3, §8, §15.2; claims shape: docs/data-model.md.
 */

export const OPERATOR_ROLES = ["admin", "supervisor", "officer", "finance", "viewer"] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];

export const PLATFORM_ROLES = [
  "superAdmin",
  "ops",
  "support",
  "identityReviewer",
  "finance",
  "auditor",
] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/** Custom claims on an operator staff member's ID token (one operator per user). */
export interface StaffClaims {
  operatorId: string;
  role: OperatorRole;
}

/** The verified identity a callable receives: what is on the caller's ID token. */
export interface Caller {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  /** True when the sign-in used a second factor (Identity Platform MFA). */
  secondFactor?: boolean;
  operatorId?: string;
  role?: string;
  platformRole?: string;
}

export type StaffStatus = "active" | "disabled";

/** `staff/{uid}` */
export interface StaffRecord {
  uid: string;
  operatorId: string;
  role: OperatorRole;
  email: string;
  status: StaffStatus;
  invitedBy: string;
  createdAt: number;
  updatedAt: number;
}

export type InviteStatus = "pending" | "accepted" | "revoked";

/** `staffInvites/{id}`: single-use, expires. */
export interface StaffInvite {
  id: string;
  operatorId: string;
  role: OperatorRole;
  /** Lower-cased. */
  email: string;
  status: InviteStatus;
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
  acceptedBy?: string;
}

export type AuthErrorCode =
  | "UNAUTHENTICATED"
  | "PERMISSION_DENIED"
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "FAILED_PRECONDITION"
  | "ALREADY_EXISTS";

export interface AuthError {
  code: AuthErrorCode;
  reason: string;
  message: string;
}

export type Failure = { ok: false; error: AuthError };
export type Result<T> = ({ ok: true } & T) | Failure;

export const fail = (code: AuthErrorCode, reason: string, message: string): Failure => ({
  ok: false,
  error: { code, reason, message },
});
