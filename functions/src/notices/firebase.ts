import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import type { Entitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import { missingObjects } from "../enforcement/storage";
import type { Caller, NoticeRecord } from "../enforcement/types";
import type { ErrorCode } from "../payments/result";
import { SANDBOX_PROVIDER, createSandboxCheckout } from "../payments/sandbox-provider";
import {
  decideDispute,
  fileDispute,
  type DecideDisputeInput,
  type FileDisputeInput,
} from "./dispute";
import { createNoticeCheckout, type PayNoticeInput } from "./pay-notice";
import type {
  ConfirmNoticeOutcome,
  DisputeRecord,
  NoticePaymentRecord,
  NoticePorts,
} from "./types";

/**
 * Firebase wiring for notice payments and disputes. Rules live in pay-notice.ts, confirm-notice-payment.ts and
 * dispute.ts; this file reads and writes Firestore (each money or status change in one transaction) and translates
 * requests. Collections: notices, policies, entitlements (read); noticePayments, disputes, auditLog and the notices
 * themselves (written here).
 */

const app = () => (getApps().length > 0 ? getApps()[0]! : initializeApp());
const db = (): Firestore => getFirestore(app());

const strip = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const noticeIdOk = (id: string) => id !== "" && !id.includes("/");

export function noticePorts(): NoticePorts {
  return {
    now: () => Date.now(),
    provider: { name: SANDBOX_PROVIDER, createCheckout: createSandboxCheckout },
    catalog: {
      async getEntitlements(operatorId) {
        const s = await db().doc(`entitlements/${operatorId}`).get();
        return s.exists ? (s.data() as Entitlements) : undefined;
      },
      async getPolicyVersions(operatorId) {
        const q = await db().collection("policies").where("operatorId", "==", operatorId).get();
        return q.docs.map((d) => d.data() as EnforcementPolicy);
      },
    },
    notices: {
      async get(id) {
        if (!noticeIdOk(id)) return undefined;
        const s = await db().doc(`notices/${id}`).get();
        return s.exists ? (s.data() as NoticeRecord) : undefined;
      },
    },
    evidence: { missing: missingObjects },
    payments: {
      async get(orderId) {
        const s = await db().doc(`noticePayments/${orderId}`).get();
        return s.exists ? (s.data() as NoticePaymentRecord) : undefined;
      },
      async createPending(payment) {
        return db().runTransaction(async (tx) => {
          const mine = db().doc(`noticePayments/${payment.orderId}`);
          const session = db().doc(`payments/${payment.orderId}`);
          const [a, b] = await Promise.all([tx.get(mine), tx.get(session)]);
          if (a.exists || b.exists) return false;
          tx.create(mine, strip(payment));
          return true;
        });
      },
      async setCheckout(orderId, checkout) {
        await db()
          .doc(`noticePayments/${orderId}`)
          .update(strip({ providerRef: checkout.providerRef, checkoutUrl: checkout.url }));
      },
      async markFailed(orderId, providerRef) {
        await db().runTransaction(async (tx) => {
          const ref = db().doc(`noticePayments/${orderId}`);
          const s = await tx.get(ref);
          if (s.exists && (s.data() as NoticePaymentRecord).status === "PENDING") {
            tx.update(ref, { status: "FAILED", providerRef });
          }
        });
      },
      async markReview(orderId, providerRef, reason) {
        return db().runTransaction(async (tx) => {
          const ref = db().doc(`noticePayments/${orderId}`);
          const s = await tx.get(ref);
          if (!s.exists) return false;
          const status = (s.data() as NoticePaymentRecord).status;
          if (status !== "PENDING" && status !== "FAILED") return false;
          tx.update(ref, { status: "REVIEW", providerRef, reviewReason: reason });
          return true;
        });
      },
      async confirmAndPay(orderId, c, apply): Promise<ConfirmNoticeOutcome> {
        return db().runTransaction(async (tx) => {
          const payRef = db().doc(`noticePayments/${orderId}`);
          const pay = await tx.get(payRef);
          if (!pay.exists) return { kind: "NOT_FOUND" } as const;
          const payment = pay.data() as NoticePaymentRecord;
          const noticeRef = db().doc(`notices/${payment.noticeId}`);
          const ns = await tx.get(noticeRef);
          const stored = ns.exists ? (ns.data() as NoticeRecord) : undefined;
          if (payment.status === "CONFIRMED") {
            return {
              kind: "ALREADY_CONFIRMED",
              payment,
              ...(stored ? { notice: stored } : {}),
            } as const;
          }
          if (payment.status !== "PENDING" && payment.status !== "FAILED") {
            return { kind: "BAD_STATE", status: payment.status } as const;
          }
          if (!stored) return { kind: "NOT_PAYABLE", reason: "NOTICE_GONE" } as const;
          const r = apply(stored, payment);
          if ("reject" in r) return { kind: "NOT_PAYABLE", reason: r.reject } as const;
          const confirmed: NoticePaymentRecord = {
            ...payment,
            status: "CONFIRMED",
            providerRef: c.providerRef,
            feesCents: c.feesCents,
            confirmedAt: c.confirmedAt,
          };
          tx.set(payRef, strip(confirmed));
          tx.set(noticeRef, strip(r.notice));
          tx.create(db().collection("auditLog").doc(), strip(r.audit));
          return { kind: "PAID", payment: confirmed, notice: r.notice } as const;
        });
      },
    },
    disputes: {
      async get(noticeId) {
        if (!noticeIdOk(noticeId)) return undefined;
        const s = await db().doc(`disputes/${noticeId}`).get();
        return s.exists ? (s.data() as DisputeRecord) : undefined;
      },
      async file(noticeId, build) {
        return db().runTransaction(async (tx) => {
          const noticeRef = db().doc(`notices/${noticeId}`);
          const disputeRef = db().doc(`disputes/${noticeId}`);
          const [ns, ds] = await Promise.all([tx.get(noticeRef), tx.get(disputeRef)]);
          if (!ns.exists) {
            return {
              ok: false,
              error: { code: "NOT_FOUND", reason: "NOTICE_NOT_FOUND", message: "no such notice" },
            } as const;
          }
          const notice = ns.data() as NoticeRecord;
          const r = build(notice, ds.exists ? (ds.data() as DisputeRecord) : undefined);
          if (!r.ok) return r;
          if ("existing" in r) {
            return { ok: true, created: false, dispute: r.existing, notice } as const;
          }
          tx.set(noticeRef, strip(r.notice));
          tx.create(disputeRef, strip(r.dispute));
          tx.create(db().collection("auditLog").doc(), strip(r.audit));
          return { ok: true, created: true, dispute: r.dispute, notice: r.notice } as const;
        });
      },
      async decide(noticeId, build) {
        return db().runTransaction(async (tx) => {
          const noticeRef = db().doc(`notices/${noticeId}`);
          const disputeRef = db().doc(`disputes/${noticeId}`);
          const [ns, ds] = await Promise.all([tx.get(noticeRef), tx.get(disputeRef)]);
          if (!ns.exists) {
            return {
              ok: false,
              error: { code: "NOT_FOUND", reason: "DISPUTE_NOT_FOUND", message: "no such dispute" },
            } as const;
          }
          const r = build(
            ns.data() as NoticeRecord,
            ds.exists ? (ds.data() as DisputeRecord) : undefined,
          );
          if (!r.ok) return r;
          tx.set(noticeRef, strip(r.notice));
          tx.set(disputeRef, strip(r.dispute));
          tx.create(db().collection("auditLog").doc(), strip(r.audit));
          return { ok: true, dispute: r.dispute, notice: r.notice } as const;
        });
      },
    },
  };
}

const HTTPS_CODE: Record<ErrorCode, ConstructorParameters<typeof HttpsError>[0]> = {
  UNAUTHENTICATED: "unauthenticated",
  PERMISSION_DENIED: "permission-denied",
  INVALID_ARGUMENT: "invalid-argument",
  NOT_FOUND: "not-found",
  FAILED_PRECONDITION: "failed-precondition",
  ALREADY_EXISTS: "already-exists",
};

const callerOf = (auth: { uid: string; token: Record<string, unknown> }): Caller => ({
  uid: auth.uid,
  operatorId: typeof auth.token.operatorId === "string" ? auth.token.operatorId : undefined,
  role: typeof auth.token.role === "string" ? auth.token.role : undefined,
});

/** "Pay" on a notice. The amount is worked out here; the request carries none. */
export const payParkingNotice = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await createNoticeCheckout(
    noticePorts(),
    { uid: req.auth.uid },
    (req.data ?? {}) as PayNoticeInput,
  );
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  return {
    orderId: r.payment.orderId,
    amountCents: r.payment.amountCents,
    status: r.payment.status,
    checkout: r.checkout,
  };
});

/** The registered owner disputes a notice. */
export const disputeParkingNotice = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await fileDispute(
    noticePorts(),
    { uid: req.auth.uid },
    (req.data ?? {}) as FileDisputeInput,
  );
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  return { dispute: r.dispute, created: r.created };
});

/** A supervisor or admin decides a dispute, with a written reason. */
export const decideNoticeDispute = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await decideDispute(
    noticePorts(),
    callerOf(req.auth),
    (req.data ?? {}) as DecideDisputeInput,
  );
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  return { dispute: r.dispute };
});
