import type { Cents } from "../money";
import type { Versioned } from "../versioning";

export const DELAYED_BOOKING_WINDOW_CHOICES = [5, 10, 15, 20, 30] as const;
export type DelayedBookingWindowMinutes = (typeof DELAYED_BOOKING_WINDOW_CHOICES)[number];

/**
 * §10.1/§10.3 "On delayed-booking expiry": councils default to the officer confirming (the booking
 * goes on the officer's revisit list); private operators default to auto-issuing the notice.
 */
export type OnDelayedBookingExpiry = "officerConfirms" | "autoIssue";

/** §10.4: car gone while a delayed booking is unpaid at expiry. The doc gives no default. */
export type CarGoneAction = "issueOnEvidence" | "cancel";

export type OperatorType = "council" | "private";

export interface OffenceCode {
  code: string;
  description: string;
  penaltyCents: Cents;
}

/** All §10.3 parameters. Amounts are placeholders in the doc; operators set their own. */
export interface PolicyParams {
  /** Minutes before the end at which reminders are sent (default 15 and 5). */
  expiryReminderMinutes: readonly number[];
  /** Time left at or below which officers see EXPIRING. */
  expiringThresholdMinutes: number;
  bookNowEnabled: boolean;
  payAfterBookingWindowMinutes: number;
  /** Admin fee when the driver pays parking after a Book Now. */
  adminFeeCents: Cents;
  delayedBookingEnabled: boolean;
  delayedBookingWindowMinutes: DelayedBookingWindowMinutes;
  onDelayedBookingExpiry: OnDelayedBookingExpiry;
  /** After this many in a month for a plate, only Book Now is available. */
  delayedBookingsPerPlatePerMonth: number;
  carGoneAction: CarGoneAction;
  offenceCodes: readonly OffenceCode[];
  /** Penalty payment due, days after issue. */
  paymentDueDays: number;
  /** Penalty rises by `increasePercent` this many days after issue. */
  escalation: { afterDays: number; increasePercent: number };
  /** Referral to the council debt process / private collection, days after issue. */
  referralAfterDays: number;
  /** Driver may dispute within this many days of issue. */
  disputeWindowDays: number;
  /**
   * Design §4.2: "End parking early (if the operator refunds unused time)". When false (the default) the
   * driver cannot end a session early for money back. Policies stored before this field existed read as false.
   */
  refundOnEarlyEnd: boolean;
  /** First-offence warning instead of a notice (§7.3 "if the operator allows it"). */
  firstOffenceWarning: boolean;
  /**
   * §8: waivers above this amount need a second approver. The doc gives no figure, so unset means
   * no second approver is required.
   */
  waiverSecondApprovalAboveCents?: Cents;
}

export interface EnforcementPolicy extends Versioned, PolicyParams {
  id: string;
  operatorId: string;
}

export interface PolicyIssue {
  path: string;
  message: string;
}
