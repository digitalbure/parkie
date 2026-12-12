import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import type { Entitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import type { RateTable } from "../domain/pricing";
import { createCheckout, type CheckoutInput } from "./checkout";
import { endSessionEarly, type EndEarlyInput } from "./end-early";
import { createExtensionCheckout, type ExtendInput } from "./extend";
import { confirmNoticePayment } from "../notices/confirm-notice-payment";
import { noticePorts } from "../notices/firebase";
import { routedOwner } from "../registration/routing";
import {
  DEFAULT_IDENTITY_SETTINGS,
  type IdentitySettings,
  type IdentityStatus,
  type VehicleRecord,
} from "../registration/types";
import { confirmPayment } from "./confirm";
import type { ErrorCode, Result } from "./result";
import {
  SANDBOX_PROVIDER,
  SIGNATURE_HEADER,
  createSandboxCheckout,
  createSandboxRefund,
  parseSandboxCallback,
} from "./sandbox-provider";
import { runSessionJob, type TickPorts } from "./ticks";
import type {
  CheckoutPorts,
  EndEarlyPorts,
  RefundRecord,
  ConfirmOutcome,
  ConfirmPorts,
  JobKind,
  PaymentRecord,
  ScheduledJob,
  SessionRecord,
  ZoneInfo,
} from "./types";

/**
 * Firebase wiring for checkout, payment callbacks and session jobs. Rules live in checkout.ts, confirm.ts and
 * ticks.ts; this file only reads and writes Firestore, enqueues Cloud Tasks and translates HTTP.
 * Collections: zones, rateTables, policies, entitlements, vehicles (read); payments, sessions (written here).
 */

const QUEUE = "sessionJobs";
const app = () => (getApps().length > 0 ? getApps()[0]! : initializeApp());

const db = (): Firestore => getFirestore(app());

/** Firestore rejects undefined values, and settings() can be called only once per process, so drop them here. */
const strip = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const list = async <T>(q: FirebaseFirestore.Query): Promise<T[]> =>
  (await q.get()).docs.map((d) => d.data() as T);

const catalog = {
  async getZone(zoneId: string): Promise<ZoneInfo | undefined> {
    if (zoneId === "" || zoneId.includes("/")) return undefined;
    const s = await db().doc(`zones/${zoneId}`).get();
    return s.exists ? ({ id: s.id, ...s.data() } as ZoneInfo) : undefined;
  },
  async getEntitlements(operatorId: string): Promise<Entitlements | undefined> {
    const s = await db().doc(`entitlements/${operatorId}`).get();
    return s.exists ? (s.data() as Entitlements) : undefined;
  },
  getRateTableVersions: (operatorId: string, rateTableId: string) =>
    list<RateTable>(
      db()
        .collection("rateTables")
        .where("operatorId", "==", operatorId)
        .where("id", "==", rateTableId),
    ),
  getPolicyVersions: (operatorId: string) =>
    list<EnforcementPolicy>(db().collection("policies").where("operatorId", "==", operatorId)),
  async getVehicleOwner(plate: string): Promise<string | null> {
    const s = await db().doc(`vehicles/${plate}`).get();
    return s.exists ? routedOwner(s.data() as VehicleRecord) : null;
  },
};

const identity: NonNullable<CheckoutPorts["identity"]> = {
  async getSettings() {
    const s = await db().doc("platformSettings/identity").get();
    const v = s.exists ? (s.data() as Partial<IdentitySettings>) : {};
    return {
      ...DEFAULT_IDENTITY_SETTINGS,
      requireIdentityForSecondSession: v.requireIdentityForSecondSession === true,
    };
  },
  async getIdentityStatus(uid) {
    const s = await db().doc(`users/${uid}`).get();
    return s.exists ? (s.data() as { identityStatus?: IdentityStatus }).identityStatus : undefined;
  },
  async countPaidSessions(uid) {
    const q = await db()
      .collection("payments")
      .where("ownerUserId", "==", uid)
      .where("status", "==", "CONFIRMED")
      .limit(1)
      .get();
    return q.size;
  },
};

const paymentStore = {
  async get(orderId: string) {
    const s = await db().doc(`payments/${orderId}`).get();
    return s.exists ? (s.data() as PaymentRecord) : undefined;
  },
};

export function checkoutPorts(): CheckoutPorts {
  return {
    now: () => Date.now(),
    provider: { name: SANDBOX_PROVIDER, createCheckout: createSandboxCheckout },
    catalog,
    identity,
    sessions: {
      async get(id) {
        const s = await db().doc(`sessions/${id}`).get();
        return s.exists ? (s.data() as SessionRecord) : undefined;
      },
      async findOpen(operatorId, zoneId, plate) {
        const q = await db()
          .collection("sessions")
          .where("operatorId", "==", operatorId)
          .where("zoneId", "==", zoneId)
          .where("plate", "==", plate)
          .where("status", "in", ["ACTIVE", "EXPIRING"])
          .limit(1)
          .get();
        return q.empty ? undefined : (q.docs[0]!.data() as SessionRecord);
      },
    },
    payments: {
      ...paymentStore,
      async createPending(payment) {
        // An orderId is one payment: refuse it if a notice payment already uses it.
        return db().runTransaction(async (tx) => {
          const mine = db().doc(`payments/${payment.orderId}`);
          const notice = db().doc(`noticePayments/${payment.orderId}`);
          const [a, b] = await Promise.all([tx.get(mine), tx.get(notice)]);
          if (a.exists || b.exists) return false;
          tx.create(mine, strip(payment));
          return true;
        });
      },
      async setCheckout(orderId, checkout) {
        await db()
          .doc(`payments/${orderId}`)
          .update(strip({ providerRef: checkout.providerRef, checkoutUrl: checkout.url }));
      },
    },
  };
}

function scheduler(): ConfirmPorts["scheduler"] {
  return {
    async schedule(jobs: ScheduledJob[]) {
      const queue = getFunctions(app()).taskQueue(
        `locations/australia-southeast1/functions/${QUEUE}`,
      );
      for (const j of jobs) {
        try {
          await queue.enqueue(
            { sessionId: j.sessionId, kind: j.kind, endAt: j.endAt },
            { scheduleTime: new Date(j.at), id: `${j.sessionId}-${j.kind}-${j.at}` },
          );
        } catch (e) {
          // The deterministic id makes a repeat enqueue a no-op.
          if ((e as { code?: string }).code !== "functions/task-already-exists") throw e;
        }
      }
    },
  };
}

export function confirmPorts(): ConfirmPorts {
  return {
    now: () => Date.now(),
    catalog: {
      getPolicyVersions: catalog.getPolicyVersions,
      getVehicleOwner: catalog.getVehicleOwner,
    },
    identity,
    payments: {
      ...paymentStore,
      async markFailed(orderId, providerRef) {
        await db().runTransaction(async (tx) => {
          const ref = db().doc(`payments/${orderId}`);
          const s = await tx.get(ref);
          if (s.exists && (s.data() as PaymentRecord).status === "PENDING")
            tx.update(ref, { status: "FAILED", providerRef });
        });
      },
      async markReview(orderId, providerRef, reason) {
        return db().runTransaction(async (tx) => {
          const ref = db().doc(`payments/${orderId}`);
          const s = await tx.get(ref);
          if (!s.exists) return false;
          const status = (s.data() as PaymentRecord).status;
          if (status !== "PENDING" && status !== "FAILED") return false;
          tx.update(ref, { status: "REVIEW", providerRef, reviewReason: reason });
          return true;
        });
      },
      async confirmAndStart(orderId, c, session, identityGate): Promise<ConfirmOutcome> {
        return db().runTransaction(async (tx) => {
          const payRef = db().doc(`payments/${orderId}`);
          const sesRef = db().doc(`sessions/${session.id}`);
          const [pay, ses] = await Promise.all([tx.get(payRef), tx.get(sesRef)]);
          if (!pay.exists) return { kind: "NOT_FOUND" } as const;
          const payment = pay.data() as PaymentRecord;
          if (payment.status === "CONFIRMED") {
            return {
              kind: "ALREADY_CONFIRMED",
              payment,
              session: ses.data() as SessionRecord,
            } as const;
          }
          if (payment.status !== "PENDING" && payment.status !== "FAILED") {
            return { kind: "BAD_STATE", status: payment.status } as const;
          }
          if (identityGate) {
            // Read inside the transaction so two concurrent first callbacks cannot both pass.
            const others = await tx.get(
              db()
                .collection("payments")
                .where("ownerUserId", "==", identityGate.uid)
                .where("status", "==", "CONFIRMED"),
            );
            const started = others.docs.some((d) => {
              const o = d.data() as PaymentRecord;
              return o.orderId !== orderId && o.kind !== "EXTEND";
            });
            if (started) {
              tx.update(payRef, {
                status: "REVIEW",
                providerRef: c.providerRef,
                reviewReason: "IDENTITY_REQUIRED: second session before the identity check",
              });
              return { kind: "IDENTITY_REQUIRED" } as const;
            }
          }
          const confirmed: PaymentRecord = {
            ...payment,
            status: "CONFIRMED",
            providerRef: c.providerRef,
            feesCents: c.feesCents,
            confirmedAt: c.confirmedAt,
            sessionId: session.id,
          };
          tx.set(payRef, strip(confirmed));
          tx.create(sesRef, strip(session));
          return { kind: "STARTED", payment: confirmed, session } as const;
        });
      },
      async confirmAndExtend(orderId, c, extend): Promise<ConfirmOutcome> {
        return db().runTransaction(async (tx) => {
          const payRef = db().doc(`payments/${orderId}`);
          const pay = await tx.get(payRef);
          if (!pay.exists) return { kind: "NOT_FOUND" } as const;
          const payment = pay.data() as PaymentRecord;
          const sesRef = db().doc(`sessions/${payment.targetSessionId ?? "-"}`);
          const ses = await tx.get(sesRef);
          if (payment.status === "CONFIRMED") {
            return {
              kind: "ALREADY_CONFIRMED",
              payment,
              session: ses.data() as SessionRecord,
            } as const;
          }
          if (payment.status !== "PENDING" && payment.status !== "FAILED") {
            return { kind: "BAD_STATE", status: payment.status } as const;
          }
          if (!ses.exists) return { kind: "NOT_EXTENDABLE", reason: "SESSION_GONE" } as const;
          const next = extend(ses.data() as SessionRecord);
          if ("reject" in next) return { kind: "NOT_EXTENDABLE", reason: next.reject } as const;
          const confirmed: PaymentRecord = {
            ...payment,
            status: "CONFIRMED",
            providerRef: c.providerRef,
            feesCents: c.feesCents,
            confirmedAt: c.confirmedAt,
            sessionId: next.id,
          };
          tx.set(payRef, strip(confirmed));
          tx.set(sesRef, strip(next));
          return { kind: "EXTENDED", payment: confirmed, session: next } as const;
        });
      },
    },
    scheduler: scheduler(),
  };
}

function tickPorts(): TickPorts {
  return {
    now: () => Date.now(),
    async getSession(id) {
      const s = await db().doc(`sessions/${id}`).get();
      return s.exists ? (s.data() as SessionRecord) : undefined;
    },
    getPolicyVersions: catalog.getPolicyVersions,
    async updateSessionState(id, expected, next) {
      return db().runTransaction(async (tx) => {
        const ref = db().doc(`sessions/${id}`);
        const s = await tx.get(ref);
        if (!s.exists) return false;
        const cur = s.data() as SessionRecord;
        if (cur.status !== expected.status || cur.endAt !== expected.endAt) return false;
        tx.set(ref, strip(next));
        return true;
      });
    },
    async sendReminder(session) {
      // No notification channel yet (FCM/SMS come later). Logged so the job path is visible.
      console.warn(`reminder due for session ${session.id}; no notification channel configured`);
    },
  };
}

export function endEarlyPorts(): EndEarlyPorts {
  return {
    now: () => Date.now(),
    provider: { refund: createSandboxRefund },
    catalog: {
      getPolicyVersions: catalog.getPolicyVersions,
      getRateTableVersions: catalog.getRateTableVersions,
    },
    sessions: {
      async get(id) {
        const s = await db().doc(`sessions/${id}`).get();
        return s.exists ? (s.data() as SessionRecord) : undefined;
      },
      async endWithRefunds(id, expected, next, refunds, audit) {
        return db().runTransaction(async (tx) => {
          const ref = db().doc(`sessions/${id}`);
          const s = await tx.get(ref);
          if (!s.exists) return false;
          const cur = s.data() as SessionRecord;
          if (cur.status !== expected.status || cur.endAt !== expected.endAt) return false;
          tx.set(ref, strip(next));
          for (const r of refunds) tx.create(db().doc(`refunds/${r.id}`), strip(r));
          tx.create(db().collection("auditLog").doc(), strip(audit));
          return true;
        });
      },
    },
    payments: {
      async getMany(ids) {
        const snaps = await Promise.all(ids.map((id) => db().doc(`payments/${id}`).get()));
        return snaps.filter((s) => s.exists).map((s) => s.data() as PaymentRecord);
      },
    },
    refunds: {
      forSession: (sessionId) =>
        list<RefundRecord>(db().collection("refunds").where("sessionId", "==", sessionId)),
      async settle(id, providerRef, settledAt) {
        await db()
          .doc(`refunds/${id}`)
          .update(strip({ status: "SUCCEEDED", providerRef, settledAt }));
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

/** The driver app calls this to pay. The amount is computed here; the request carries none. */
export const createParkingCheckout = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await createCheckout(
    checkoutPorts(),
    { uid: req.auth.uid },
    (req.data ?? {}) as CheckoutInput,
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

/** Adds time to a running session. As for checkout, the request carries no amount. */
export const extendParkingSession = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await createExtensionCheckout(
    checkoutPorts(),
    { uid: req.auth.uid },
    (req.data ?? {}) as ExtendInput,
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

/** "End parking early": ends the session and refunds the unused time, where the operator allows it. */
export const endParkingSessionEarly = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await endSessionEarly(
    endEarlyPorts(),
    { uid: req.auth.uid },
    (req.data ?? {}) as EndEarlyInput,
  );
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  return { sessionId: r.sessionId, refundCents: r.refundCents, refundStatus: r.refundStatus };
});

/**
 * Provider callback. Only the sandbox provider exists, and it is switched on explicitly
 * (PAYMENT_PROVIDER=sandbox plus PAYMENT_SANDBOX_SECRET), so a production project cannot be paid with it by accident.
 */
export const paymentCallback = onRequest(async (req, res) => {
  if (process.env.PAYMENT_PROVIDER !== SANDBOX_PROVIDER) {
    res.status(503).json({ error: "no payment provider configured" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).end();
    return;
  }
  const raw = req.rawBody?.toString("utf8") ?? "";
  const parsed = parseSandboxCallback(
    raw,
    req.header(SIGNATURE_HEADER),
    process.env.PAYMENT_SANDBOX_SECRET ?? "",
  );
  if (!parsed.ok) {
    res.status(parsed.reason === "NO_SECRET" ? 503 : 400).json({ error: parsed.reason });
    return;
  }
  const session = await confirmPayment(confirmPorts(), parsed.callback);
  // Not a session payment: it may be a notice payment (a separate collection, the same callback).
  const r: Result<{ outcome: string }> =
    !session.ok && session.error.code === "NOT_FOUND"
      ? await confirmNoticePayment(noticePorts(), parsed.callback)
      : session;
  if (r.ok) {
    res.json({ outcome: r.outcome });
  } else if (r.error.code === "NOT_FOUND") {
    res.status(404).json({ error: r.error.reason });
  } else {
    // Non-2xx so the provider retries; the handler is idempotent.
    res.status(500).json({ error: r.error.reason });
  }
});

/** Cloud Tasks target for the reminders and expiry ticks scheduled when a session starts. */
export const sessionJobs = onTaskDispatched(
  {
    retryConfig: { maxAttempts: 5, minBackoffSeconds: 10 },
    rateLimits: { maxConcurrentDispatches: 20 },
  },
  async (req) => {
    const { sessionId, kind, endAt } = req.data as {
      sessionId?: string;
      kind?: JobKind;
      endAt?: number;
    };
    if (
      typeof sessionId !== "string" ||
      !["REMINDER", "EXPIRING_TICK", "EXPIRE_TICK"].includes(String(kind))
    )
      return;
    await runSessionJob(
      tickPorts(),
      sessionId,
      kind as JobKind,
      typeof endAt === "number" ? endAt : undefined,
    );
  },
);
