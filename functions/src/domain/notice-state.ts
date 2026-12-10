import type { Cents } from "./money";
import { escalatedAmount, findOffence, noticeDeadlines, type EnforcementPolicy } from "./policy";
import { accept, reject, type Transition } from "./state-machine";

/**
 * Notice state machine (§10.2), run server-side only.
 *
 *   —            Book Now submitted with evidence     → ISSUED
 *   ISSUED       pays parking + admin fee in window    → CANCELLED_PARKING_PAID
 *   ISSUED       pays the penalty                      → PAID
 *   ESCALATED    pays the (escalated) penalty          → PAID
 *   ISSUED       driver disputes (within window)       → DISPUTED
 *   DISPUTED     operator upholds / rejects            → CANCELLED / ISSUED
 *   ISSUED       escalation date passes                → ESCALATED (amount rises)
 *   ESCALATED    final date passes                     → REFERRED
 *   open states  payment found before the notice time  → VOID_PAID_BEFORE_NOTICE
 *   open states  waiver approved                       → WAIVED
 *
 * "Open" = ISSUED, DISPUTED, ESCALATED, REFERRED. PAID, CANCELLED, CANCELLED_PARKING_PAID, VOID and
 * WAIVED are final. Time spent in DISPUTED pushes back the due, escalation and referral dates.
 * Everything not listed is an illegal transition.
 */

export type NoticeStatus =
  | "ISSUED"
  | "CANCELLED_PARKING_PAID"
  | "PAID"
  | "DISPUTED"
  | "CANCELLED"
  | "ESCALATED"
  | "REFERRED"
  | "VOID_PAID_BEFORE_NOTICE"
  | "WAIVED";

export const OPEN_NOTICE_STATUSES: readonly NoticeStatus[] = [
  "ISSUED",
  "DISPUTED",
  "ESCALATED",
  "REFERRED",
];

/** §10.4: a duplicate notice for the same plate, zone and overstay is blocked. */
export interface NoticeKey {
  /** Normalised plate. */
  plate: string;
  zoneId: string;
  /** Identifies the overstay, e.g. the expired session's id. */
  overstayId: string;
}

export interface NoticeState {
  status: NoticeStatus;
  key: NoticeKey;
  offenceCode: string;
  /** The notice stores the policy version applied (CLAUDE.md). */
  policyVersion: number;
  /** Server time the notice was issued (UTC epoch ms). */
  issuedAt: number;
  /** Penalty before escalation. */
  baseAmountCents: Cents;
  /** Amount currently owed: base, or escalated. */
  amountCents: Cents;
  /** Set while DISPUTED. */
  disputedAt?: number;
  /** Total time spent in DISPUTED so far, in ms. */
  pausedMs: number;
}

export type NoticeEvent =
  | {
      type: "SUBMITTED";
      now: number;
      key: NoticeKey;
      offenceCode: string;
      /** Photos attached as evidence (plate + context, minimum 2). */
      photoCount: number;
      /** The officer confirmed the plate; a notice is never issued from an unconfirmed read. */
      plateConfirmed: boolean;
    }
  | { type: "TICK"; now: number }
  | { type: "PARKING_AND_FEE_PAID"; now: number }
  | { type: "PENALTY_PAID"; now: number }
  | { type: "DISPUTE_FILED"; now: number }
  | { type: "DISPUTE_UPHELD"; now: number; reason: string }
  | { type: "DISPUTE_REJECTED"; now: number; reason: string }
  | { type: "PAYMENT_FOUND_BEFORE_NOTICE"; now: number; paymentConfirmedAt: number }
  | { type: "WAIVED"; now: number; approvedBy: readonly string[] };

export type NoticeEffect =
  | { type: "COLLECT_PENALTY"; amountCents: Cents }
  | { type: "COLLECT_ADMIN_FEE"; amountCents: Cents }
  | { type: "REFER_FOR_COLLECTION" };

export interface NoticeContext {
  /** Must be the version stored on the notice (for notices that already exist). */
  policy: EnforcementPolicy;
  /** Keys of notices already issued; used only by SUBMITTED to block duplicates. */
  existingNotices?: readonly NoticeKey[];
  /**
   * The plate's enforcement history at this operator, across all zones and with no time window.
   * Required by SUBMITTED when `policy.firstOffenceWarning` is on (never silently issue a penalty
   * because the history was not supplied).
   */
  offenceHistory?: readonly OffenceRecord[];
}

/** A prior outcome for a plate; "WARNING" is a first-offence warning issued earlier. */
export interface OffenceRecord {
  plate: string;
  outcome: NoticeStatus | "WARNING";
}

/** Outcomes that do not count as a prior offence: the notice was voided, cancelled or waived. */
const NOT_AN_OFFENCE: readonly OffenceRecord["outcome"][] = [
  "VOID_PAID_BEFORE_NOTICE",
  "CANCELLED_PARKING_PAID",
  "CANCELLED",
  "WAIVED",
];

/** True when the plate has no earlier offence (a prior warning counts as one). */
export function isFirstOffence(history: readonly OffenceRecord[], plate: string): boolean {
  return !history.some((h) => h.plate === plate && !NOT_AN_OFFENCE.includes(h.outcome));
}

export type NoticeTransition = Transition<NoticeState, NoticeEffect>;

/** The minimum evidence (§5.1, §7.3): plate photo + context photo. */
export const MIN_EVIDENCE_PHOTOS = 2;

export function sameNoticeKey(a: NoticeKey, b: NoticeKey): boolean {
  return a.plate === b.plate && a.zoneId === b.zoneId && a.overstayId === b.overstayId;
}

/** True when a notice for this plate, zone and overstay already exists, whatever its status. */
export function isDuplicateNotice(existing: readonly NoticeKey[], candidate: NoticeKey): boolean {
  return existing.some((k) => sameNoticeKey(k, candidate));
}

/**
 * §10.4: a payment confirmation (server timestamp) that strictly PRECEDES the notice voids it. A
 * payment at the very same instant does not.
 */
export function shouldVoidForPriorPayment(paymentConfirmedAt: number, noticeAt: number): boolean {
  return paymentConfirmedAt < noticeAt;
}

const illegal = (state: NoticeState | undefined, event: NoticeEvent): NoticeTransition =>
  reject(
    "ILLEGAL_TRANSITION",
    "ILLEGAL_TRANSITION",
    `${event.type} is not allowed from ${state ? state.status : "no notice"}`,
  );

export function transitionNotice(
  state: NoticeState | undefined,
  event: NoticeEvent,
  ctx: NoticeContext,
): NoticeTransition {
  if (state === undefined) {
    return event.type === "SUBMITTED" ? submit(event, ctx) : illegal(state, event);
  }
  if (event.type === "SUBMITTED") return illegal(state, event);
  if (state.policyVersion !== ctx.policy.version) {
    return reject(
      "INVALID_EVENT",
      "POLICY_VERSION_MISMATCH",
      `notice was issued under policy v${state.policyVersion}, not v${ctx.policy.version}`,
    );
  }

  // Time-driven moves (escalation, referral) are applied first, so an event that arrives after a
  // deadline but before the next tick is judged against the state it would be in on the server.
  // Exception: a payment that predates the notice voids it as issued, so nothing may escalate or
  // refer it first (a referral effect would send an invalid notice to collections).
  const voidsForPriorPayment =
    event.type === "PAYMENT_FOUND_BEFORE_NOTICE" &&
    isOpen(state) &&
    shouldVoidForPriorPayment(event.paymentConfirmedAt, state.issuedAt);
  const advanced = voidsForPriorPayment
    ? { state, effects: [] as NoticeEffect[] }
    : advance(state, event.now, ctx.policy);
  const current = advanced.state;
  const lead = advanced.effects;
  const done = (next: NoticeState, effects: NoticeEffect[] = []): NoticeTransition =>
    accept(next, [...lead, ...effects]);

  switch (event.type) {
    case "TICK":
      return done(current);

    case "PARKING_AND_FEE_PAID": {
      if (current.status !== "ISSUED") return illegal(state, event);
      const until = noticeDeadlines(
        ctx.policy,
        current.issuedAt,
        current.pausedMs,
      ).payAfterBookingUntil;
      if (event.now > until) {
        return reject(
          "WINDOW_CLOSED",
          "PAY_AFTER_BOOKING_WINDOW_CLOSED",
          "the pay-after-booking window has ended",
        );
      }
      return done({ ...current, status: "CANCELLED_PARKING_PAID" }, [
        { type: "COLLECT_ADMIN_FEE", amountCents: ctx.policy.adminFeeCents },
      ]);
    }

    case "PENALTY_PAID": {
      if (current.status !== "ISSUED" && current.status !== "ESCALATED")
        return illegal(state, event);
      return done({ ...current, status: "PAID" }, [
        { type: "COLLECT_PENALTY", amountCents: current.amountCents },
      ]);
    }

    case "DISPUTE_FILED": {
      if (current.status !== "ISSUED") return illegal(state, event);
      const { disputeUntil } = noticeDeadlines(ctx.policy, current.issuedAt);
      if (event.now > disputeUntil) {
        return reject("WINDOW_CLOSED", "DISPUTE_WINDOW_CLOSED", "the dispute window has ended");
      }
      return done({ ...current, status: "DISPUTED", disputedAt: event.now });
    }

    case "DISPUTE_UPHELD":
    case "DISPUTE_REJECTED": {
      if (current.status !== "DISPUTED" || current.disputedAt === undefined) {
        return illegal(state, event);
      }
      if (event.reason.trim() === "") {
        return reject("INVALID_EVENT", "REASON_REQUIRED", "a decision needs a reason");
      }
      const next = clearDispute(current);
      if (event.type === "DISPUTE_UPHELD") return done({ ...next, status: "CANCELLED" });
      // The dispute clock stops while open: the time spent waiting is added to the deadlines.
      const waited = Math.max(0, event.now - current.disputedAt);
      return done({ ...next, status: "ISSUED", pausedMs: current.pausedMs + waited });
    }

    case "PAYMENT_FOUND_BEFORE_NOTICE": {
      if (!isOpen(current)) return illegal(state, event);
      if (!shouldVoidForPriorPayment(event.paymentConfirmedAt, current.issuedAt)) {
        return reject(
          "INVALID_EVENT",
          "PAYMENT_NOT_BEFORE_NOTICE",
          "the payment was not confirmed before the notice time",
        );
      }
      return done({ ...clearDispute(current), status: "VOID_PAID_BEFORE_NOTICE" });
    }

    case "WAIVED": {
      if (!isOpen(current)) return illegal(state, event);
      const approvers = new Set(event.approvedBy.map((a) => a.trim()).filter((a) => a !== ""));
      if (approvers.size === 0) {
        return reject("INVALID_EVENT", "APPROVER_REQUIRED", "a waiver needs an approver");
      }
      const threshold = ctx.policy.waiverSecondApprovalAboveCents;
      if (threshold !== undefined && current.amountCents > threshold && approvers.size < 2) {
        return reject(
          "NOT_ALLOWED",
          "SECOND_APPROVER_REQUIRED",
          "waivers above the operator's threshold need a second approver",
        );
      }
      return done({ ...clearDispute(current), status: "WAIVED" });
    }
  }
}

function submit(
  event: Extract<NoticeEvent, { type: "SUBMITTED" }>,
  ctx: NoticeContext,
): NoticeTransition {
  const { policy } = ctx;
  if (!policy.bookNowEnabled) {
    return reject("NOT_ALLOWED", "BOOK_NOW_DISABLED", "Book Now is not enabled for this operator");
  }
  if (!event.plateConfirmed) {
    return reject(
      "NOT_ALLOWED",
      "PLATE_NOT_CONFIRMED",
      "a notice can never be issued from an unconfirmed plate read",
    );
  }
  if (event.photoCount < MIN_EVIDENCE_PHOTOS) {
    return reject(
      "NOT_ALLOWED",
      "INSUFFICIENT_EVIDENCE",
      `at least ${MIN_EVIDENCE_PHOTOS} photos (plate + context) are required`,
    );
  }
  const offence = findOffence(policy, event.offenceCode);
  if (!offence) {
    return reject(
      "INVALID_EVENT",
      "UNKNOWN_OFFENCE_CODE",
      `unknown offence code ${event.offenceCode}`,
    );
  }
  if (isDuplicateNotice(ctx.existingNotices ?? [], event.key)) {
    return reject(
      "NOT_ALLOWED",
      "DUPLICATE_NOTICE",
      "a notice for this plate, zone and overstay already exists",
    );
  }
  if (policy.firstOffenceWarning) {
    if (ctx.offenceHistory === undefined) {
      return reject(
        "INVALID_EVENT",
        "OFFENCE_HISTORY_REQUIRED",
        "the policy allows a first-offence warning, so the plate's offence history is needed",
      );
    }
    if (isFirstOffence(ctx.offenceHistory, event.key.plate)) {
      // No notice is issued. The caller records a "WARNING" outcome for the plate (§7.3).
      return reject(
        "NOT_ALLOWED",
        "FIRST_OFFENCE_WARNING",
        "first offence: issue a warning instead of a penalty notice",
      );
    }
  }
  return accept({
    status: "ISSUED",
    key: event.key,
    offenceCode: offence.code,
    policyVersion: policy.version,
    issuedAt: event.now,
    baseAmountCents: offence.penaltyCents,
    amountCents: offence.penaltyCents,
    pausedMs: 0,
  });
}

function isOpen(state: NoticeState): boolean {
  return OPEN_NOTICE_STATUSES.includes(state.status);
}

function clearDispute(state: NoticeState): NoticeState {
  const next = { ...state };
  delete next.disputedAt;
  return next;
}

/** Applies the escalation and referral dates that have passed by `now` (strictly after). */
function advance(
  state: NoticeState,
  now: number,
  policy: EnforcementPolicy,
): { state: NoticeState; effects: NoticeEffect[] } {
  let current = state;
  const effects: NoticeEffect[] = [];
  const dl = noticeDeadlines(policy, current.issuedAt, current.pausedMs);
  if (current.status === "ISSUED" && now > dl.escalatesAt) {
    current = {
      ...current,
      status: "ESCALATED",
      amountCents: escalatedAmount(current.baseAmountCents, policy),
    };
  }
  if (current.status === "ESCALATED" && now > dl.referredAt) {
    current = { ...current, status: "REFERRED" };
    effects.push({ type: "REFER_FOR_COLLECTION" });
  }
  return { state: current, effects };
}
