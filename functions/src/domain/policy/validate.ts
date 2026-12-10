import { isCents } from "../money";
import { DELAYED_BOOKING_WINDOW_CHOICES, type EnforcementPolicy, type PolicyIssue } from "./types";

const isPosInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
const isNonNegInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Structural checks run before a policy version can be published. Empty = valid. */
export function validatePolicy(policy: EnforcementPolicy): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  const reminders = policy.expiryReminderMinutes;
  if (!reminders.every(isPosInt) || new Set(reminders).size !== reminders.length) {
    add("expiryReminderMinutes", "reminders must be unique positive whole minutes");
  }
  if (!isPosInt(policy.expiringThresholdMinutes)) {
    add("expiringThresholdMinutes", "must be a positive whole number of minutes");
  }
  if (!isPosInt(policy.payAfterBookingWindowMinutes)) {
    add("payAfterBookingWindowMinutes", "must be a positive whole number of minutes");
  }
  if (!isCents(policy.adminFeeCents)) add("adminFeeCents", "must be a non-negative integer");
  if (!DELAYED_BOOKING_WINDOW_CHOICES.includes(policy.delayedBookingWindowMinutes)) {
    add(
      "delayedBookingWindowMinutes",
      `must be one of ${DELAYED_BOOKING_WINDOW_CHOICES.join(", ")} minutes`,
    );
  }
  if (!isNonNegInt(policy.delayedBookingsPerPlatePerMonth)) {
    add("delayedBookingsPerPlatePerMonth", "must be a non-negative whole number");
  }
  if (!isPosInt(policy.paymentDueDays)) add("paymentDueDays", "must be a positive whole number");
  if (!isPosInt(policy.escalation.afterDays)) {
    add("escalation.afterDays", "must be a positive whole number of days");
  }
  if (!isNonNegInt(policy.escalation.increasePercent)) {
    add("escalation.increasePercent", "must be a non-negative whole percentage");
  }
  if (!isPosInt(policy.referralAfterDays)) {
    add("referralAfterDays", "must be a positive whole number of days");
  } else if (
    isPosInt(policy.escalation.afterDays) &&
    policy.referralAfterDays <= policy.escalation.afterDays
  ) {
    add("referralAfterDays", "referral must come after escalation (a notice escalates first)");
  }
  if (!isPosInt(policy.disputeWindowDays)) {
    add("disputeWindowDays", "must be a positive whole number of days");
  }
  if (
    policy.waiverSecondApprovalAboveCents !== undefined &&
    !isCents(policy.waiverSecondApprovalAboveCents)
  ) {
    add("waiverSecondApprovalAboveCents", "must be a non-negative integer");
  }

  const seen = new Set<string>();
  policy.offenceCodes.forEach((oc, i) => {
    if (oc.code.trim() === "") add(`offenceCodes[${i}].code`, "must not be empty");
    if (seen.has(oc.code)) add(`offenceCodes[${i}].code`, `duplicate offence code ${oc.code}`);
    seen.add(oc.code);
    if (!isCents(oc.penaltyCents)) {
      add(`offenceCodes[${i}].penaltyCents`, "must be a non-negative integer");
    }
  });
  return issues;
}
