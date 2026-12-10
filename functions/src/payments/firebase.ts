import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import type { Entitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import type { RateTable } from "../domain/pricing";
import { createCheckout, type CheckoutInput } from "./checkout";
import { confirmPayment } from "./confirm";
import type { ErrorCode } from "./result";
import {
  SANDBOX_PROVIDER,
  SIGNATURE_HEADER,
  createSandboxCheckout,
  parseSandboxCallback,
} from "./sandbox-provider";
import { runSessionJob, type TickPorts } from "./ticks";
import type {
  CheckoutPorts,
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
    const owner = s.exists ? (s.data() as { ownerUserId?: unknown }).ownerUserId : undefined;
    return typeof owner === "string" ? owner : null;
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
    sessions: {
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
        try {
          await db().doc(`payments/${payment.orderId}`).create(strip(payment));
          return true;
        } catch (e) {
          if ((e as { code?: number }).code === 6) return false; // ALREADY_EXISTS
          throw e;
        }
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
            { sessionId: j.sessionId, kind: j.kind },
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
      async confirmAndStart(orderId, c, session): Promise<ConfirmOutcome> {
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
        if (!s.exists || (s.data() as SessionRecord).status !== expected) return false;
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
  const r = await confirmPayment(confirmPorts(), parsed.callback);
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
    const { sessionId, kind } = req.data as { sessionId?: string; kind?: JobKind };
    if (
      typeof sessionId !== "string" ||
      !["REMINDER", "EXPIRING_TICK", "EXPIRE_TICK"].includes(String(kind))
    )
      return;
    await runSessionJob(tickPorts(), sessionId, kind as JobKind);
  },
);
