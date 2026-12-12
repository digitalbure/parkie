import { computeEntitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import { policy as basePolicy, MIN, T0 } from "../enforcement/test-support";
import type { NoticeRecord } from "../enforcement/types";
import type { AuditEntry } from "../payments/types";
import type {
  ConfirmNoticeOutcome,
  DisputeRecord,
  NoticePaymentRecord,
  NoticePorts,
} from "./types";

export { MIN, T0 };
export const DAY = 24 * 60 * MIN;

export const policy = (over: Partial<EnforcementPolicy> = {}): EnforcementPolicy =>
  basePolicy({ ...over });

/** A freshly issued notice: FJ$20 base, issued at T0, owned by driver "owner1" at operator opA. */
export const notice = (over: Partial<NoticeRecord> = {}): NoticeRecord =>
  ({
    kind: "NOTICE",
    id: "opA-draft-0001",
    noticeNo: "OPA-2026-000001",
    operatorId: "opA",
    plate: "LT1234",
    plateDisplay: "LT 1234",
    zoneId: "z1",
    ownerUserId: "owner1",
    officerId: "off1",
    deviceId: "dev-1",
    gps: { lat: -18.14, lng: 178.44 },
    photos: ["evidence/opA/draft-0001/plate.jpg", "evidence/opA/draft-0001/context.jpg"],
    capturedAt: T0,
    timeline: [{ at: T0, event: "ISSUED", by: "off1" }],
    status: "ISSUED",
    key: { plate: "LT1234", zoneId: "z1", overstayId: "order-0001" },
    offenceCode: "OVERSTAY",
    policyVersion: 1,
    issuedAt: T0,
    baseAmountCents: 2000,
    amountCents: 2000,
    pausedMs: 0,
    ...over,
  }) as NoticeRecord;

export function makeWorld() {
  const w = {
    time: T0 + DAY,
    notices: new Map<string, NoticeRecord>([[notice().id, notice()]]),
    policies: [policy()],
    entitlements: computeEntitlements(
      { operatorId: "opA", plan: "starter", addOns: [], status: "active" },
      T0,
    ) as ReturnType<typeof computeEntitlements> | undefined,
    payments: new Map<string, NoticePaymentRecord>(),
    /** orderIds used by session payments, which a notice payment must not reuse. */
    sessionOrderIds: new Set<string>(),
    disputes: new Map<string, DisputeRecord>(),
    audit: [] as AuditEntry[],
    uploaded: null as Set<string> | null,
    checkouts: 0,
  };

  const ports: NoticePorts = {
    now: () => w.time,
    provider: {
      name: "sandbox",
      async createCheckout(order) {
        w.checkouts += 1;
        return { providerRef: `sandbox-${order.orderId}` };
      },
    },
    catalog: {
      async getEntitlements() {
        return w.entitlements;
      },
      async getPolicyVersions() {
        return w.policies;
      },
    },
    notices: {
      async get(id) {
        return w.notices.get(id);
      },
    },
    evidence: {
      async missing(paths) {
        return w.uploaded ? paths.filter((x) => !w.uploaded!.has(x)) : [];
      },
    },
    payments: {
      async get(orderId) {
        return w.payments.get(orderId);
      },
      async createPending(payment) {
        if (w.payments.has(payment.orderId) || w.sessionOrderIds.has(payment.orderId)) return false;
        w.payments.set(payment.orderId, payment);
        return true;
      },
      async setCheckout(orderId, checkout) {
        const p = w.payments.get(orderId)!;
        w.payments.set(orderId, {
          ...p,
          ...(checkout.providerRef !== undefined ? { providerRef: checkout.providerRef } : {}),
          ...(checkout.url !== undefined ? { checkoutUrl: checkout.url } : {}),
        });
      },
      async markFailed(orderId, providerRef) {
        const p = w.payments.get(orderId);
        if (p?.status === "PENDING")
          w.payments.set(orderId, { ...p, status: "FAILED", providerRef });
      },
      async markReview(orderId, providerRef, reason) {
        const p = w.payments.get(orderId);
        if (!p || (p.status !== "PENDING" && p.status !== "FAILED")) return false;
        w.payments.set(orderId, { ...p, status: "REVIEW", providerRef, reviewReason: reason });
        return true;
      },
      async confirmAndPay(orderId, c, apply): Promise<ConfirmNoticeOutcome> {
        const payment = w.payments.get(orderId);
        if (!payment) return { kind: "NOT_FOUND" };
        const stored = w.notices.get(payment.noticeId);
        if (payment.status === "CONFIRMED") {
          return { kind: "ALREADY_CONFIRMED", payment, ...(stored ? { notice: stored } : {}) };
        }
        if (payment.status !== "PENDING" && payment.status !== "FAILED") {
          return { kind: "BAD_STATE", status: payment.status };
        }
        if (!stored) return { kind: "NOT_PAYABLE", reason: "NOTICE_GONE" };
        const r = apply(stored, payment);
        if ("reject" in r) return { kind: "NOT_PAYABLE", reason: r.reject };
        const confirmed: NoticePaymentRecord = {
          ...payment,
          status: "CONFIRMED",
          providerRef: c.providerRef,
          ...(c.feesCents !== undefined ? { feesCents: c.feesCents } : {}),
          confirmedAt: c.confirmedAt,
        };
        w.payments.set(orderId, confirmed);
        w.notices.set(r.notice.id, r.notice);
        w.audit.push(r.audit);
        return { kind: "PAID", payment: confirmed, notice: r.notice };
      },
    },
    disputes: {
      async get(noticeId) {
        return w.disputes.get(noticeId);
      },
      async file(noticeId, build) {
        const n = w.notices.get(noticeId);
        if (!n)
          return {
            ok: false,
            error: { code: "NOT_FOUND", reason: "NOTICE_NOT_FOUND", message: "no such notice" },
          };
        const r = build(n, w.disputes.get(noticeId));
        if (!r.ok) return r;
        if ("existing" in r) return { ok: true, created: false, dispute: r.existing, notice: n };
        w.notices.set(r.notice.id, r.notice);
        w.disputes.set(r.dispute.id, r.dispute);
        w.audit.push(r.audit);
        return { ok: true, created: true, dispute: r.dispute, notice: r.notice };
      },
      async decide(noticeId, build) {
        const n = w.notices.get(noticeId);
        if (!n)
          return {
            ok: false,
            error: { code: "NOT_FOUND", reason: "DISPUTE_NOT_FOUND", message: "no such dispute" },
          };
        const r = build(n, w.disputes.get(noticeId));
        if (!r.ok) return r;
        w.notices.set(r.notice.id, r.notice);
        w.disputes.set(r.dispute.id, r.dispute);
        w.audit.push(r.audit);
        return { ok: true, dispute: r.dispute, notice: r.notice };
      },
    },
  };
  return { w, ports };
}

export type World = ReturnType<typeof makeWorld>;

export const owner = { uid: "owner1" };
export const supervisor = { uid: "sup1", operatorId: "opA", role: "supervisor" };
