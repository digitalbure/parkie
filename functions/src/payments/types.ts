import type { Entitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import type { RateTable, VehicleClass } from "../domain/pricing";
import type { SessionState } from "../domain/session-state";

/**
 * Checkout and payment confirmation: shared types (design §11, §12 "Pay" flow, §13.1).
 * The server prices; the client never sends an amount. `payments/{orderId}` is the idempotency key.
 */

export type PaymentStatus =
  | "PENDING"
  | "CONFIRMED"
  | "FAILED"
  /** The provider reported success for a different amount than we quoted: held for reconciliation. */
  | "REVIEW";

/** `payments/{orderId}` */
export interface PaymentRecord {
  orderId: string;
  operatorId: string;
  provider: string;
  providerRef?: string;
  status: PaymentStatus;
  /** What the driver is charged: fixed at checkout. */
  amountCents: number;
  feesCents?: number;
  /** The signed-in driver who paid. Rules let them read their own payments. */
  ownerUserId: string;
  /** Normalised plate being paid for (any plate may be paid by any signed-in driver). */
  plate: string;
  plateDisplay: string;
  zoneId: string;
  vehicleClass: VehicleClass;
  durationMinutes: number;
  rateTableId: string;
  rateTableVersion: number;
  /** Set once confirmed: the session this payment started (equal to the orderId). */
  sessionId?: string;
  reviewReason?: string;
  /** Hosted checkout URL from the provider, kept so a retry can return it. */
  checkoutUrl?: string;
  createdAt: number;
  confirmedAt?: number;
}

/** `sessions/{id}`: the id is the orderId of the payment that started it, so a replay cannot duplicate it. */
export interface SessionRecord extends SessionState {
  id: string;
  operatorId: string;
  zoneId: string;
  plate: string;
  plateDisplay: string;
  vehicleClass: VehicleClass;
  amountCents: number;
  paymentIds: string[];
  /** The vehicle's registered owner; null while the plate is unregistered. */
  ownerUserId: string | null;
  /** Who paid (may differ from the owner). */
  payerUid: string;
  policyVersion: number;
  rateTableId: string;
  rateTableVersion: number;
  createdAt: number;
}

/** Read model of a zone as far as checkout needs it. */
export interface ZoneInfo {
  id: string;
  operatorId: string;
  published: boolean;
  rateTableId: string;
}

export type JobKind = "REMINDER" | "EXPIRING_TICK" | "EXPIRE_TICK";

/** A time-triggered job for a session, fired through Cloud Tasks. Names are deterministic. */
export interface ScheduledJob {
  sessionId: string;
  kind: JobKind;
  at: number;
}

/** What a payment provider adapter returns when a checkout is created. */
export interface ProviderCheckout {
  providerRef?: string;
  /** Hosted checkout or approval URL, if the provider uses one. */
  url?: string;
}

/** A verified, normalised provider callback. Signature checks happen in the adapter. */
export interface ProviderCallback {
  orderId: string;
  providerRef: string;
  outcome: "SUCCESS" | "FAILED";
  amountCents: number;
  feesCents?: number;
}

export type ConfirmOutcome =
  | { kind: "STARTED"; payment: PaymentRecord; session: SessionRecord }
  | { kind: "ALREADY_CONFIRMED"; payment: PaymentRecord; session: SessionRecord }
  | { kind: "NOT_FOUND" }
  | { kind: "BAD_STATE"; status: PaymentStatus };

export interface CheckoutPorts {
  now(): number;
  provider: {
    name: string;
    createCheckout(order: PaymentRecord): Promise<ProviderCheckout>;
  };
  catalog: {
    getZone(zoneId: string): Promise<ZoneInfo | undefined>;
    getEntitlements(operatorId: string): Promise<Entitlements | undefined>;
    /** Every version of the rate table; the caller picks the one in force. */
    getRateTableVersions(operatorId: string, rateTableId: string): Promise<RateTable[]>;
    getVehicleOwner(plate: string): Promise<string | null>;
  };
  sessions: {
    /** An ACTIVE or EXPIRING session for this plate in this zone, if any. */
    findOpen(operatorId: string, zoneId: string, plate: string): Promise<SessionRecord | undefined>;
  };
  payments: {
    get(orderId: string): Promise<PaymentRecord | undefined>;
    /** Creates the pending payment; false if the orderId already exists. */
    createPending(payment: PaymentRecord): Promise<boolean>;
    /** Stores what the provider returned so retries get the same checkout back. */
    setCheckout(orderId: string, checkout: ProviderCheckout): Promise<void>;
  };
}

export interface ConfirmPorts {
  now(): number;
  catalog: {
    getPolicyVersions(operatorId: string): Promise<EnforcementPolicy[]>;
    getVehicleOwner(plate: string): Promise<string | null>;
  };
  payments: {
    get(orderId: string): Promise<PaymentRecord | undefined>;
    markFailed(orderId: string, providerRef: string): Promise<void>;
    /**
     * Conditional: only a PENDING (or FAILED) payment moves to REVIEW. Returns false, changing nothing,
     * when the payment is in any other state (e.g. confirmed by a concurrent callback).
     */
    markReview(orderId: string, providerRef: string, reason: string): Promise<boolean>;
    /**
     * Atomic and idempotent: if the payment is PENDING (or FAILED, a late success) it becomes CONFIRMED
     * and the session is created; a payment already CONFIRMED returns the stored session untouched.
     */
    confirmAndStart(
      orderId: string,
      confirmation: { providerRef: string; feesCents?: number; confirmedAt: number },
      session: SessionRecord,
    ): Promise<ConfirmOutcome>;
  };
  scheduler: {
    /** Idempotent: the same job is never queued twice. */
    schedule(jobs: ScheduledJob[]): Promise<void>;
  };
}
