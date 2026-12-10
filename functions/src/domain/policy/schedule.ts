import { addPercent, type Cents } from "../money";
import { DAY_MS, MINUTE_MS, fijiLocal } from "../time";
import type { EnforcementPolicy, OffenceCode } from "./types";

export interface NoticeDeadlines {
  /** Pay parking + admin fee instead of the penalty until here (§10.2). Not paused by disputes. */
  payAfterBookingUntil: number;
  /** Penalty due. */
  payBy: number;
  /** Penalty rises at this instant. */
  escalatesAt: number;
  /** Referred to the debt process at this instant. */
  referredAt: number;
  /** Last moment a dispute may be filed. */
  disputeUntil: number;
}

/**
 * All notice deadlines from the issue time. `pausedMs` is the total time the notice has spent in
 * DISPUTED ("dispute clock stops while open", §10.2): it pushes back the payment, escalation and
 * referral dates so a driver is never penalised for time spent waiting on the operator.
 */
export function noticeDeadlines(
  policy: EnforcementPolicy,
  issuedAt: number,
  pausedMs = 0,
): NoticeDeadlines {
  if (!Number.isFinite(pausedMs) || pausedMs < 0) {
    throw new RangeError("pausedMs must be a non-negative number");
  }
  return {
    payAfterBookingUntil: issuedAt + policy.payAfterBookingWindowMinutes * MINUTE_MS,
    payBy: issuedAt + policy.paymentDueDays * DAY_MS + pausedMs,
    escalatesAt: issuedAt + policy.escalation.afterDays * DAY_MS + pausedMs,
    referredAt: issuedAt + policy.referralAfterDays * DAY_MS + pausedMs,
    disputeUntil: issuedAt + policy.disputeWindowDays * DAY_MS,
  };
}

/** The penalty after escalation (+50% by default), rounded half-up to the cent. */
export function escalatedAmount(baseCents: Cents, policy: EnforcementPolicy): Cents {
  return addPercent(baseCents, policy.escalation.increasePercent);
}

export function findOffence(policy: EnforcementPolicy, code: string): OffenceCode | undefined {
  return policy.offenceCodes.find((o) => o.code === code);
}

export type DelayedBookingCheck =
  { ok: true } | { ok: false; reason: "DISABLED" | "MONTHLY_LIMIT_REACHED" };

/**
 * §10.3: delayed bookings per plate per month ("3, then Book Now only"). `usedThisMonth` is the
 * number already started for the plate in the same Fiji calendar month (see {@link fijiMonthOf}).
 */
export function checkDelayedBookingAllowed(
  policy: EnforcementPolicy,
  usedThisMonth: number,
): DelayedBookingCheck {
  if (!policy.delayedBookingEnabled) return { ok: false, reason: "DISABLED" };
  if (usedThisMonth >= policy.delayedBookingsPerPlatePerMonth) {
    return { ok: false, reason: "MONTHLY_LIMIT_REACHED" };
  }
  return { ok: true };
}

/** Month bucket (`YYYY-MM`, Fiji local) used to count delayed bookings per plate. */
export function fijiMonthOf(instantMs: number): string {
  return fijiLocal(instantMs).month;
}

/** Instants (ascending) at which expiry reminders fire for a session ending at `endMs`. */
export function reminderTimes(policy: EnforcementPolicy, endMs: number): number[] {
  return [...policy.expiryReminderMinutes].sort((a, b) => b - a).map((m) => endMs - m * MINUTE_MS);
}
