import type {
  CheckoutPorts,
  ConfirmOutcome,
  ConfirmPorts,
  EndEarlyPorts,
  AuditEntry,
  RefundRecord,
  PaymentRecord,
  ScheduledJob,
  SessionRecord,
} from "./types";
import { computeEntitlements } from "../domain/entitlements";
import { createPolicy } from "../domain/policy";
import type { RateTable } from "../domain/pricing";

export const T0 = Date.parse("2026-12-10T09:00:00+12:00");
export const HOUR = 60;

export const rateTable = (over: Partial<RateTable> = {}): RateTable => ({
  id: "rt1",
  operatorId: "opA",
  version: 1,
  effectiveFrom: 0,
  billing: { mode: "perUnit", unitMinutes: 60 },
  bands: [{ startMinute: 0, endMinute: 1440, rateCents: 150 }],
  freeMinutes: 0,
  maxStayMinutes: 600,
  ...over,
});

export const policy = (version = 1, effectiveFrom = 0) => ({
  ...createPolicy({
    id: "pol",
    operatorId: "opA",
    version,
    effectiveFrom,
    operatorType: "council",
    carGoneAction: "cancel",
  }),
});

export const entitlements = (core = true) => {
  const e = computeEntitlements(
    { operatorId: "opA", plan: "starter", addOns: [], status: "active" },
    T0,
  );
  return { ...e, modules: { ...e.modules, core } };
};

export function makeWorld() {
  const w = {
    time: T0,
    payments: new Map<string, PaymentRecord>(),
    sessions: new Map<string, SessionRecord>(),
    jobs: [] as ScheduledJob[],
    providerCalls: 0,
    zones: new Map([["z1", { id: "z1", operatorId: "opA", published: true, rateTableId: "rt1" }]]),
    tables: [rateTable()],
    policies: [policy()],
    entitlements: entitlements() as ReturnType<typeof entitlements> | undefined,
    owners: new Map<string, string>(),
    scheduleFails: false,
    refunds: new Map<string, RefundRecord>(),
    audit: [] as AuditEntry[],
    refundCalls: [] as { refundId: string; amountCents: number }[],
    refundFails: false,
    providerFailsOnce: false,
    beforeReview: undefined as (() => void) | undefined,
  };
  const checkout: CheckoutPorts = {
    now: () => w.time,
    provider: {
      name: "sandbox",
      async createCheckout(order) {
        w.providerCalls++;
        if (w.providerFailsOnce) {
          w.providerFailsOnce = false;
          throw new Error("provider down");
        }
        return { providerRef: `prov-${order.orderId}`, url: "https://sandbox.test/pay" };
      },
    },
    catalog: {
      async getZone(id) {
        return w.zones.get(id);
      },
      async getEntitlements() {
        return w.entitlements;
      },
      async getRateTableVersions() {
        return w.tables;
      },
      async getVehicleOwner(plate) {
        return w.owners.get(plate) ?? null;
      },
    },
    sessions: {
      async get(id) {
        return w.sessions.get(id);
      },
      async findOpen(op, zone, plate) {
        return [...w.sessions.values()].find(
          (s) =>
            s.operatorId === op &&
            s.zoneId === zone &&
            s.plate === plate &&
            (s.status === "ACTIVE" || s.status === "EXPIRING"),
        );
      },
    },
    payments: {
      async get(id) {
        return w.payments.get(id);
      },
      async createPending(pay) {
        if (w.payments.has(pay.orderId)) return false;
        w.payments.set(pay.orderId, pay);
        return true;
      },
      async setCheckout(id, c) {
        const p = w.payments.get(id);
        if (p) w.payments.set(id, { ...p, providerRef: c.providerRef, checkoutUrl: c.url });
      },
    },
  };
  const confirm: ConfirmPorts = {
    now: () => w.time,
    catalog: {
      async getPolicyVersions() {
        return w.policies;
      },
      async getVehicleOwner(plate) {
        return w.owners.get(plate) ?? null;
      },
    },
    payments: {
      async get(id) {
        return w.payments.get(id);
      },
      async markFailed(id, providerRef) {
        const p = w.payments.get(id);
        if (p) w.payments.set(id, { ...p, status: "FAILED", providerRef });
      },
      async markReview(id, providerRef, reason) {
        const p = w.payments.get(id);
        if (w.beforeReview) w.beforeReview();
        const cur = w.payments.get(id);
        if (!p || !cur || (cur.status !== "PENDING" && cur.status !== "FAILED")) return false;
        w.payments.set(id, { ...cur, status: "REVIEW", providerRef, reviewReason: reason });
        return true;
      },
      async confirmAndStart(id, c, session, gate): Promise<ConfirmOutcome> {
        const p = w.payments.get(id);
        if (!p) return { kind: "NOT_FOUND" };
        if (p.status === "CONFIRMED") {
          return { kind: "ALREADY_CONFIRMED", payment: p, session: w.sessions.get(id)! };
        }
        if (p.status !== "PENDING" && p.status !== "FAILED")
          return { kind: "BAD_STATE", status: p.status };
        if (
          gate &&
          [...w.payments.values()].some(
            (o) =>
              o.ownerUserId === gate.uid &&
              o.status === "CONFIRMED" &&
              o.orderId !== id &&
              o.kind !== "EXTEND",
          )
        ) {
          w.payments.set(id, {
            ...p,
            status: "REVIEW",
            providerRef: c.providerRef,
            reviewReason: "IDENTITY_REQUIRED: second session before the identity check",
          });
          return { kind: "IDENTITY_REQUIRED" };
        }
        const next: PaymentRecord = {
          ...p,
          status: "CONFIRMED",
          providerRef: c.providerRef,
          feesCents: c.feesCents,
          confirmedAt: c.confirmedAt,
          sessionId: session.id,
        };
        w.payments.set(id, next);
        w.sessions.set(session.id, session);
        return { kind: "STARTED", payment: next, session };
      },
      async confirmAndExtend(id, c, extend): Promise<ConfirmOutcome> {
        const p = w.payments.get(id);
        if (!p) return { kind: "NOT_FOUND" };
        const s = w.sessions.get(p.targetSessionId ?? "");
        if (p.status === "CONFIRMED") return { kind: "ALREADY_CONFIRMED", payment: p, session: s! };
        if (p.status !== "PENDING" && p.status !== "FAILED")
          return { kind: "BAD_STATE", status: p.status };
        if (!s) return { kind: "NOT_EXTENDABLE", reason: "SESSION_GONE" };
        const next = extend(s);
        if ("reject" in next) return { kind: "NOT_EXTENDABLE", reason: next.reject };
        const done: PaymentRecord = {
          ...p,
          status: "CONFIRMED",
          providerRef: c.providerRef,
          confirmedAt: c.confirmedAt,
          sessionId: s.id,
        };
        w.payments.set(id, done);
        w.sessions.set(s.id, next);
        return { kind: "EXTENDED", payment: done, session: next };
      },
    },
    scheduler: {
      async schedule(jobs) {
        if (w.scheduleFails) throw new Error("tasks down");
        for (const j of jobs) {
          if (
            !w.jobs.some((x) => x.sessionId === j.sessionId && x.kind === j.kind && x.at === j.at)
          )
            w.jobs.push(j);
        }
      },
    },
  };
  const endEarly: EndEarlyPorts = {
    now: () => w.time,
    provider: {
      async refund(_payment, amountCents, refundId) {
        w.refundCalls.push({ refundId, amountCents });
        if (w.refundFails) throw new Error("provider down");
        return { providerRef: `rf-${refundId}` };
      },
    },
    catalog: {
      async getPolicyVersions() {
        return w.policies;
      },
      async getRateTableVersions() {
        return w.tables;
      },
    },
    sessions: {
      async get(id) {
        return w.sessions.get(id);
      },
      async endWithRefunds(id, expected, next, refunds, audit) {
        const cur = w.sessions.get(id);
        if (!cur || cur.status !== expected.status || cur.endAt !== expected.endAt) return false;
        w.sessions.set(id, next);
        for (const r of refunds) w.refunds.set(r.id, r);
        w.audit.push(audit);
        return true;
      },
    },
    payments: {
      async getMany(ids) {
        return ids.flatMap((i) => (w.payments.has(i) ? [w.payments.get(i)!] : []));
      },
    },
    refunds: {
      async forSession(sessionId) {
        return [...w.refunds.values()].filter((r) => r.sessionId === sessionId);
      },
      async settle(id, providerRef, settledAt) {
        const r = w.refunds.get(id);
        if (r) w.refunds.set(id, { ...r, status: "SUCCEEDED", providerRef, settledAt });
      },
    },
  };
  return { w, checkout, confirm, endEarly };
}
