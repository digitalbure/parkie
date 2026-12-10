import { canWriteAdmin } from "./compute";
import type { Entitlements, LimitResource, LimitValue } from "./types";

/** §2.2: limits warn at 80% of the allowance. */
export const LIMIT_WARNING_PERCENT = 80;

export type LimitState = "ok" | "warn" | "limitReached";

export interface LimitCheck {
  state: LimitState;
  used: number;
  limit: LimitValue;
  /** Creating one MORE of the resource would stay within the limit. */
  canCreate: boolean;
}

/**
 * Limits are enforced softly (§2.2): a warning from 80%, and a block only on CREATING a new
 * site, bay, officer or lane beyond the allowance. Existing activity is never stopped by this.
 */
export function evaluateLimit(limit: LimitValue, used: number): LimitCheck {
  if (!Number.isSafeInteger(used) || used < 0) {
    throw new RangeError("used must be a non-negative whole number");
  }
  if (limit === "unlimited") return { state: "ok", used, limit, canCreate: true };
  if (used >= limit) return { state: "limitReached", used, limit, canCreate: false };
  const warn = used * 100 >= limit * LIMIT_WARNING_PERCENT;
  return { state: warn ? "warn" : "ok", used, limit, canCreate: true };
}

export type CreateDecision =
  | { allowed: true; warn: boolean }
  | { allowed: false; reason: "READ_ONLY_ADMIN" | "LIMIT_REACHED" };

/** Whether an admin may create one more `resource` right now (read-only admin and limits). */
export function canCreateResource(
  entitlements: Entitlements,
  resource: LimitResource,
  used: number,
): CreateDecision {
  if (!canWriteAdmin(entitlements)) return { allowed: false, reason: "READ_ONLY_ADMIN" };
  const check = evaluateLimit(entitlements.limits[resource], used);
  if (!check.canCreate) return { allowed: false, reason: "LIMIT_REACHED" };
  // Warn when the new one would take the operator to 80% or more of the allowance.
  const after = evaluateLimit(entitlements.limits[resource], used + 1);
  return { allowed: true, warn: after.state !== "ok" };
}
