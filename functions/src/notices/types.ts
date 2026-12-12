import type { Entitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import type { NoticeRecord } from "../enforcement/types";
import type { Failure } from "../payments/result";
import type {
  AuditEntry,
  PaymentStatus,
  ProviderCallback,
  ProviderCheckout,
} from "../payments/types";

/**
 * Paying a notice and disputing it (design §10.2, §18.2). Money and status changes run only on the server.
 * The driver never sends an amount; the server works it out from the notice and its own clock.
 */

/** `noticePayments/{orderId}`: kept apart from session payments, which carry zone and rate-table fields. */
export interface NoticePaymentRecord {
  orderId: string;
  operatorId: string;
  provider: string;
  providerRef?: string;
  status: PaymentStatus;
  /** What the driver is charged, fixed at checkout (the escalated amount, if the notice had escalated by then). */
  amountCents: number;
  feesCents?: number;
  /** The signed-in driver who paid; rules let them read their own payments. Any driver may pay any notice. */
  ownerUserId: string;
  noticeId: string;
  noticeNo: string;
  plate: string;
  /** The notice state the quote was made from. */
  quotedStatus: "ISSUED" | "ESCALATED";
  reviewReason?: string;
  checkoutUrl?: string;
  createdAt: number;
  confirmedAt?: number;
}

export type DisputeStatus = "OPEN" | "UPHELD" | "REJECTED";

/** `disputes/{noticeId}`: at most one dispute per notice, so the id is the notice's id. */
export interface DisputeRecord {
  id: string;
  operatorId: string;
  noticeId: string;
  noticeNo: string;
  plate: string;
  /** The registered owner who filed it (the only one who can). Rules let them read it. */
  ownerUserId: string;
  reason: string;
  /** Storage paths under `disputes/<operatorId>/<noticeId>/`. */
  attachments: string[];
  status: DisputeStatus;
  filedAt: number;
  /** Ten working days after filing (§18.2). Shown in the queue; nothing happens automatically when it passes. */
  decisionDueAt: number;
  decision?: { by: string; reason: string; at: number };
}

/** What a transactional adapter needs to write once a pure step has decided. */
export interface PayWrite {
  notice: NoticeRecord;
  audit: AuditEntry;
}
export interface FileWrite {
  notice: NoticeRecord;
  dispute: DisputeRecord;
  audit: AuditEntry;
}
export interface DecideWrite {
  notice: NoticeRecord;
  dispute: DisputeRecord;
  audit: AuditEntry;
}

export type ConfirmNoticeOutcome =
  | { kind: "PAID"; payment: NoticePaymentRecord; notice: NoticeRecord }
  | { kind: "ALREADY_CONFIRMED"; payment: NoticePaymentRecord; notice?: NoticeRecord }
  /** Money arrived but the notice can no longer take it (disputed, waived, already paid...). */
  | { kind: "NOT_PAYABLE"; reason: string }
  | { kind: "NOT_FOUND" }
  | { kind: "BAD_STATE"; status: PaymentStatus };

export interface NoticePorts {
  now(): number;
  provider: {
    name: string;
    createCheckout(order: { orderId: string; amountCents: number }): Promise<ProviderCheckout>;
  };
  catalog: {
    getEntitlements(operatorId: string): Promise<Entitlements | undefined>;
    getPolicyVersions(operatorId: string): Promise<EnforcementPolicy[]>;
  };
  notices: {
    get(id: string): Promise<NoticeRecord | undefined>;
  };
  evidence: {
    /** Of these storage paths, the ones with no uploaded object. */
    missing(paths: string[]): Promise<string[]>;
  };
  payments: {
    get(orderId: string): Promise<NoticePaymentRecord | undefined>;
    /**
     * Creates the pending payment. False when the orderId is already used, here or by a session payment, so one
     * orderId is only ever one payment.
     */
    createPending(payment: NoticePaymentRecord): Promise<boolean>;
    setCheckout(orderId: string, checkout: ProviderCheckout): Promise<void>;
    markFailed(orderId: string, providerRef: string): Promise<void>;
    /** Conditional: only a PENDING (or FAILED) payment moves to REVIEW; false when it is in any other state. */
    markReview(orderId: string, providerRef: string, reason: string): Promise<boolean>;
    /**
     * Atomic and idempotent: confirms the payment and writes the paid notice and audit entry in one transaction.
     * `apply` is pure and may run more than once; it returns what to write or why the notice cannot take the money.
     * A payment already CONFIRMED returns the stored notice untouched.
     */
    confirmAndPay(
      orderId: string,
      confirmation: { providerRef: string; feesCents?: number; confirmedAt: number },
      apply: (notice: NoticeRecord, payment: NoticePaymentRecord) => PayWrite | { reject: string },
    ): Promise<ConfirmNoticeOutcome>;
  };
  disputes: {
    get(noticeId: string): Promise<DisputeRecord | undefined>;
    /**
     * Atomic: reads the notice and any dispute, runs `build`, and writes what it returns. `build` is pure and may run
     * more than once. NOT_FOUND when there is no such notice.
     */
    file(
      noticeId: string,
      build: (
        notice: NoticeRecord,
        existing: DisputeRecord | undefined,
      ) => Failure | ({ ok: true } & FileWrite) | { ok: true; existing: DisputeRecord },
    ): Promise<
      Failure | { ok: true; created: boolean; dispute: DisputeRecord; notice: NoticeRecord }
    >;
    decide(
      noticeId: string,
      build: (
        notice: NoticeRecord,
        dispute: DisputeRecord | undefined,
      ) => Failure | ({ ok: true } & DecideWrite),
    ): Promise<Failure | { ok: true; dispute: DisputeRecord; notice: NoticeRecord }>;
  };
}

export type { ProviderCallback };
