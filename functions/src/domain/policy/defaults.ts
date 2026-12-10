import type { CarGoneAction, EnforcementPolicy, OperatorType, PolicyParams } from "./types";

/**
 * §10.3 example defaults. `carGoneAction` is deliberately absent: the doc makes it an operator
 * setting (§10.4) without a default, so it must be chosen explicitly. Offence codes start empty:
 * councils use their by-laws, private operators their posted terms.
 */
export function defaultPolicyParams(
  operatorType: OperatorType,
): Omit<PolicyParams, "carGoneAction"> {
  return {
    expiryReminderMinutes: [15, 5],
    expiringThresholdMinutes: 10,
    bookNowEnabled: true,
    payAfterBookingWindowMinutes: 10,
    adminFeeCents: 500,
    delayedBookingEnabled: true,
    delayedBookingWindowMinutes: 10,
    onDelayedBookingExpiry: operatorType === "council" ? "officerConfirms" : "autoIssue",
    delayedBookingsPerPlatePerMonth: 3,
    offenceCodes: [],
    paymentDueDays: 28,
    escalation: { afterDays: 28, increasePercent: 50 },
    referralAfterDays: 56,
    disputeWindowDays: 14,
    firstOffenceWarning: false,
    refundOnEarlyEnd: false,
  };
}

export interface CreatePolicyInput {
  id: string;
  operatorId: string;
  version: number;
  /** UTC epoch ms; the policy never affects sessions paid before this. */
  effectiveFrom: number;
  operatorType: OperatorType;
  /** No default exists in the design doc: the operator must choose. */
  carGoneAction: CarGoneAction;
  overrides?: Partial<Omit<PolicyParams, "carGoneAction">>;
}

export function createPolicy(input: CreatePolicyInput): EnforcementPolicy {
  return {
    id: input.id,
    operatorId: input.operatorId,
    version: input.version,
    effectiveFrom: input.effectiveFrom,
    ...defaultPolicyParams(input.operatorType),
    ...input.overrides,
    carGoneAction: input.carGoneAction,
  };
}
