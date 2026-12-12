import type { IdentitySettings, UserRecord, VehicleRecord } from "./types";

/**
 * Who a notice or session record routes to for a plate: the owner only once the vehicle is verified
 * (design threat table: identity check before notices route to an account). Unverified or unknown: nobody.
 */
export function routedOwner(
  vehicle: Pick<VehicleRecord, "ownerUserId" | "verified"> | undefined,
): string | null {
  return vehicle && vehicle.verified === true && typeof vehicle.ownerUserId === "string"
    ? vehicle.ownerUserId
    : null;
}

/**
 * Design §4.1 step 8: the identity check is required before a driver's second session. Off by default.
 * `priorPaidSessions` is how many confirmed session payments the driver already has.
 */
export function identityGate(
  settings: IdentitySettings,
  user: Pick<UserRecord, "identityStatus"> | undefined,
  priorPaidSessions: number,
): { allowed: true } | { allowed: false; reason: "IDENTITY_REQUIRED" } {
  if (!settings.requireIdentityForSecondSession) return { allowed: true };
  if (priorPaidSessions < 1) return { allowed: true };
  return user?.identityStatus === "VERIFIED"
    ? { allowed: true }
    : { allowed: false, reason: "IDENTITY_REQUIRED" };
}
