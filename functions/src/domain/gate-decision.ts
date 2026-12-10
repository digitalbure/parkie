import type { Cents } from "./money";
import { MINUTE_MS } from "./time";

/**
 * Gate decision (§8.1 decision order, §23.1 boom gates).
 *
 *   block list → exemption → valid pass right now → parking credit / saved payment → pay at exit
 *
 * SAFETY (CLAUDE.md, ADR 0004): gate software must never lock an exit shut because of billing state.
 *  - The operator's SUBSCRIPTION / entitlement state is deliberately not an input here.
 *  - At EXIT the decision is never DENY. The worst outcome is HOLD_FOR_PAYMENT for a real,
 *    known balance, and an attendant / help-button override is always offered with it.
 *  - Missing data, an unknown amount or being offline at exit all fail OPEN.
 *  - The block list applies at ENTRY only, so a car can never be trapped inside.
 *
 * Not covered here (the design doc does not define their precedence, or they belong to the gate
 * agent / ANPR layer): after-hours behaviour (locked / exit-only / open), plate-not-read and
 * misread flows, tailgating and the settle-in buffer's billing (see pricing `settleInMinutes`).
 *
 * The caller resolves every lookup (block list, permits, credit …) from its local cache and passes
 * plain facts, so the decision is a pure function of them. Every decision carries its reason, for
 * the audit log ("every decision is logged with the reason").
 */

export type GateDirection = "entry" | "exit";

/** Per-operator gate settings (§23.1 operator settings, §8.1). */
export interface GateSettings {
  /** §8.1 block list: "Deny, or allow with an alert (operator's choice)". Entry only. */
  blockedPlateAction: "deny" | "allowWithAlert";
  /** §23.1 plates with unpaid notices: "Allow entry with a reminder, or deny". Entry only. */
  unpaidNoticeAction: "allowWithReminder" | "deny";
  /** §23.1 offline policy: open for known plates and permits only, or open for all and charge later. */
  offlinePolicy: "knownOnly" | "openAll";
  /** §23.1 exit grace after paying (time to reach the exit); 15 min in the example. */
  exitGraceMinutes: number;
}

export interface GateInput {
  direction: GateDirection;
  /** UTC epoch ms. */
  now: number;
  /** False when the gate agent cannot reach the platform and is working from its local cache. */
  online: boolean;
  /** Plate (or lane rule) is on the block list. */
  isBlocked: boolean;
  /** Exemption: police, ambulance, fire, council vehicles, mobility permits. Always open; logged. */
  hasExemption: boolean;
  /** A pass that is valid right now (days/hours/max stay/entry limits already checked). */
  hasValidPass: boolean;
  /** Sufficient parking credit, or an opted-in saved card that can be charged. */
  hasCreditOrSavedPayment: boolean;
  hasUnpaidNotices: boolean;
  /** The plate is a known vehicle/permit in the local cache (used by the offline policy). */
  plateKnown: boolean;
  /** Exit only. */
  exit?: {
    /** End of the time already paid for this visit, if any. */
    paidUntil?: number;
    /** What is still owed for this visit, priced by the caller; null/undefined = could not be worked out. */
    amountDueCents?: Cents | null;
  };
}

export type GateAction = "OPEN" | "DENY" | "HOLD_FOR_PAYMENT";

export type GateReason =
  | "BLOCKED_PLATE_DENIED"
  | "BLOCKED_PLATE_ALLOWED_WITH_ALERT"
  | "BLOCKED_PLATE_EXIT_ALLOWED"
  | "EXEMPTION"
  | "UNPAID_NOTICES_DENIED"
  | "VALID_PASS"
  | "OFFLINE_UNKNOWN_PLATE"
  | "OFFLINE_OPEN"
  | "OFFLINE_EXIT"
  | "PAID_WITHIN_EXIT_GRACE"
  | "AMOUNT_UNKNOWN"
  | "NOTHING_DUE"
  | "CREDIT_OR_SAVED_PAYMENT"
  | "PAY_AT_EXIT"
  | "PAYMENT_REQUIRED";

export type GateAlert = "BLOCKED_PLATE" | "OFFLINE_EXIT_UNVERIFIED" | "DATA_MISSING_AT_EXIT";

export interface GateDecision {
  action: GateAction;
  reason: GateReason;
  alerts: GateAlert[];
  /** Show the driver a reminder about unpaid notices (entry, "allow with a reminder"). */
  reminder?: "UNPAID_NOTICES";
  /** How the visit is settled when it opens without a payment having been made. */
  charge?: "CREDIT_OR_SAVED_PAYMENT" | "ON_RECONNECT";
  /** What is owed, when known (always present on HOLD_FOR_PAYMENT). */
  amountDueCents?: Cents;
  /** An attendant / help-button can always open the barrier when it is not already open. */
  attendantCanOverride: boolean;
}

export function decideGate(input: GateInput, settings: GateSettings): GateDecision {
  return input.direction === "entry" ? decideEntry(input, settings) : decideExit(input, settings);
}

function open(
  reason: GateReason,
  extra: Partial<Omit<GateDecision, "action" | "reason" | "alerts" | "attendantCanOverride">> & {
    alerts?: GateAlert[];
  } = {},
): GateDecision {
  const { alerts = [], ...rest } = extra;
  return { action: "OPEN", reason, alerts, attendantCanOverride: false, ...rest };
}

function decideEntry(input: GateInput, settings: GateSettings): GateDecision {
  // 1. Block list.
  if (input.isBlocked) {
    if (settings.blockedPlateAction === "deny") {
      return {
        action: "DENY",
        reason: "BLOCKED_PLATE_DENIED",
        alerts: ["BLOCKED_PLATE"],
        attendantCanOverride: true,
      };
    }
    return open("BLOCKED_PLATE_ALLOWED_WITH_ALERT", { alerts: ["BLOCKED_PLATE"] });
  }

  // 2. Exemption: always open.
  if (input.hasExemption) return open("EXEMPTION");

  // Plates with unpaid notices: deny, or allow with a reminder (operator's choice).
  const reminder = input.hasUnpaidNotices ? ({ reminder: "UNPAID_NOTICES" } as const) : {};
  if (input.hasUnpaidNotices && settings.unpaidNoticeAction === "deny") {
    return {
      action: "DENY",
      reason: "UNPAID_NOTICES_DENIED",
      alerts: [],
      attendantCanOverride: true,
    };
  }

  // 3. Valid pass right now.
  if (input.hasValidPass) return open("VALID_PASS", reminder);

  // Offline: open for known plates and permits only, or open for all and charge on reconnect.
  if (!input.online) {
    if (settings.offlinePolicy === "knownOnly" && !input.plateKnown) {
      return {
        action: "DENY",
        reason: "OFFLINE_UNKNOWN_PLATE",
        alerts: [],
        attendantCanOverride: true,
        ...reminder,
      };
    }
    return open("OFFLINE_OPEN", { charge: "ON_RECONNECT", ...reminder });
  }

  // 4. Parking credit or saved payment: hands-free, charged on exit.
  if (input.hasCreditOrSavedPayment) {
    return open("CREDIT_OR_SAVED_PAYMENT", { charge: "CREDIT_OR_SAVED_PAYMENT", ...reminder });
  }

  // 5. Pay at exit: entry is free to open, the barrier at the exit guarantees payment.
  return open("PAY_AT_EXIT", reminder);
}

function decideExit(input: GateInput, settings: GateSettings): GateDecision {
  const amount = input.exit?.amountDueCents;
  const known = typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0;
  const owed = known ? { amountDueCents: amount } : {};

  // 1. Block list: applies at entry only. A blocked car is let out, with an alert.
  if (input.isBlocked) {
    return open("BLOCKED_PLATE_EXIT_ALLOWED", { alerts: ["BLOCKED_PLATE"], ...owed });
  }
  // 2. Exemption. 3. Valid pass.
  if (input.hasExemption) return open("EXEMPTION");
  if (input.hasValidPass) return open("VALID_PASS");

  // Offline: payment cannot be verified, so never hold. Charge on reconnect.
  if (!input.online) {
    return open("OFFLINE_EXIT", {
      charge: "ON_RECONNECT",
      alerts: ["OFFLINE_EXIT_UNVERIFIED"],
      ...owed,
    });
  }

  // Already paid and still within the time allowed to reach the exit.
  const paidUntil = input.exit?.paidUntil;
  if (
    paidUntil !== undefined &&
    Number.isFinite(paidUntil) &&
    input.now <= paidUntil + settings.exitGraceMinutes * MINUTE_MS
  ) {
    return open("PAID_WITHIN_EXIT_GRACE");
  }

  // Cannot work out what is owed: fail open rather than hold a car on bad data.
  if (!known) return open("AMOUNT_UNKNOWN", { alerts: ["DATA_MISSING_AT_EXIT"] });

  if (amount === 0) return open("NOTHING_DUE", { amountDueCents: 0 });

  // 4. Parking credit or saved payment.
  if (input.hasCreditOrSavedPayment) {
    return open("CREDIT_OR_SAVED_PAYMENT", {
      charge: "CREDIT_OR_SAVED_PAYMENT",
      amountDueCents: amount,
    });
  }

  // 5. Pay at exit: the one case the barrier stays closed, for a known balance, never for billing
  // state of the operator, and always with an attendant override.
  return {
    action: "HOLD_FOR_PAYMENT",
    reason: "PAYMENT_REQUIRED",
    alerts: [],
    amountDueCents: amount,
    attendantCanOverride: true,
  };
}
