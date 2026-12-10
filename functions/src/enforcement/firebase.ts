import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import type { Entitlements } from "../domain/entitlements";
import type { EnforcementPolicy } from "../domain/policy";
import type { OffenceRecord } from "../domain/notice-state";
import type { ErrorCode } from "../payments/result";
import type { SessionRecord, ZoneInfo } from "../payments/types";
import { checkCar, type CheckCarInput } from "./check-car";
import { fitsHistory, issueNotice, type IssueInput } from "./issue-notice";
import type {
  Caller,
  EnforcementPorts,
  IssueOutcome,
  NoticeRecord,
  StoredRecord,
  WarningRecord,
} from "./types";

/**
 * Firebase wiring for enforcement. Rules live in check-car.ts, issue-notice.ts and situation.ts; this file only
 * reads and writes Firestore and translates requests. Collections: zones, entitlements, policies, vehicles,
 * sessions, operators (read); scans, notices, warnings, noticeKeys, noticeCounters, auditLog (written here).
 */

const app = () => (getApps().length > 0 ? getApps()[0]! : initializeApp());
const db = (): Firestore => getFirestore(app());

/** Firestore rejects undefined values. */
const strip = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const list = async <T>(q: FirebaseFirestore.Query): Promise<T[]> =>
  (await q.get()).docs.map((d) => d.data() as T);

const pad = (n: number) => String(n).padStart(6, "0");

export function enforcementPorts(): EnforcementPorts {
  return {
    now: () => Date.now(),
    catalog: {
      async getZone(zoneId) {
        if (zoneId === "" || zoneId.includes("/")) return undefined;
        const s = await db().doc(`zones/${zoneId}`).get();
        return s.exists ? ({ id: s.id, ...s.data() } as ZoneInfo) : undefined;
      },
      async getEntitlements(operatorId) {
        const s = await db().doc(`entitlements/${operatorId}`).get();
        return s.exists ? (s.data() as Entitlements) : undefined;
      },
      getPolicyVersions: (operatorId) =>
        list<EnforcementPolicy>(db().collection("policies").where("operatorId", "==", operatorId)),
      async getVehicle(plate) {
        const s = await db().doc(`vehicles/${plate}`).get();
        if (!s.exists) return undefined;
        const owner = (s.data() as { ownerUserId?: unknown }).ownerUserId;
        return { ownerUserId: typeof owner === "string" ? owner : null };
      },
      async getNoticePrefix(operatorId) {
        const s = await db().doc(`operators/${operatorId}`).get();
        const v = s.exists ? (s.data() as { noticePrefix?: unknown }).noticePrefix : undefined;
        return typeof v === "string" ? v : undefined;
      },
    },
    sessions: {
      async latestForPlate(operatorId, zoneId, plate) {
        // Needs the composite index in firestore.indexes.json.
        const q = await db()
          .collection("sessions")
          .where("operatorId", "==", operatorId)
          .where("zoneId", "==", zoneId)
          .where("plate", "==", plate)
          .orderBy("endAt", "desc")
          .limit(1)
          .get();
        return q.empty ? undefined : (q.docs[0]!.data() as SessionRecord);
      },
    },
    notices: {
      async get(id) {
        const [n, w] = await Promise.all([
          db().doc(`notices/${id}`).get(),
          db().doc(`warnings/${id}`).get(),
        ]);
        if (n.exists) return n.data() as NoticeRecord;
        return w.exists ? (w.data() as WarningRecord) : undefined;
      },
      async recentForPlate(operatorId, plate, sinceMs) {
        const all = await list<NoticeRecord>(
          db()
            .collection("notices")
            .where("operatorId", "==", operatorId)
            .where("plate", "==", plate),
        );
        return all.filter((n) => n.issuedAt >= sinceMs).sort((a, b) => b.issuedAt - a.issuedAt);
      },
      async history(operatorId, plate): Promise<OffenceRecord[]> {
        const [notices, warnings] = await Promise.all([
          list<NoticeRecord>(
            db()
              .collection("notices")
              .where("operatorId", "==", operatorId)
              .where("plate", "==", plate),
          ),
          list<WarningRecord>(
            db()
              .collection("warnings")
              .where("operatorId", "==", operatorId)
              .where("plate", "==", plate),
          ),
        ]);
        return [
          ...notices.map((n) => ({ plate, outcome: n.status })),
          ...warnings.map(() => ({ plate, outcome: "WARNING" as const })),
        ];
      },
      async issue(record, numbering, audit, guard): Promise<IssueOutcome> {
        return db().runTransaction(async (tx) => {
          const col = record.kind === "NOTICE" ? "notices" : "warnings";
          const ref = db().doc(`${col}/${record.id}`);
          const k = record.key;
          const keyRef = db().doc(
            `noticeKeys/${record.operatorId}_${k.plate}_${k.zoneId}_${k.overstayId}`,
          );
          const counterRef = db().doc(`noticeCounters/${record.operatorId}_${numbering.year}`);
          // One marker per plate: every issue for the plate writes it, so two concurrent issues in different
          // zones contend on this document and the second retries against the first one's history.
          const markRef = db().doc(`plateOffenceMarks/${record.operatorId}_${k.plate}`);
          const [mine, claimed, counter, mark] = await Promise.all([
            tx.get(ref),
            tx.get(keyRef),
            record.kind === "NOTICE" ? tx.get(counterRef) : Promise.resolve(undefined),
            tx.get(markRef),
          ]);
          void mark;
          if (mine.exists) return { kind: "EXISTS", record: mine.data() as StoredRecord };
          if (claimed.exists) return { kind: "DUPLICATE" };
          if (guard?.firstOffenceWarning) {
            const [ns, ws] = await Promise.all([
              tx.get(
                db()
                  .collection("notices")
                  .where("operatorId", "==", record.operatorId)
                  .where("plate", "==", k.plate),
              ),
              tx.get(
                db()
                  .collection("warnings")
                  .where("operatorId", "==", record.operatorId)
                  .where("plate", "==", k.plate),
              ),
            ]);
            const history: OffenceRecord[] = [
              ...ns.docs.map((d) => ({
                plate: k.plate,
                outcome: (d.data() as NoticeRecord).status,
              })),
              ...ws.docs.map(() => ({ plate: k.plate, outcome: "WARNING" as const })),
            ];
            const fits = fitsHistory(record.kind, history, k.plate);
            if (!fits.ok) return { kind: "HISTORY_CHANGED", firstOffence: fits.firstOffence };
          }
          let stored: StoredRecord;
          if (record.kind === "NOTICE") {
            const next = ((counter?.data() as { next?: number } | undefined)?.next ?? 0) + 1;
            tx.set(counterRef, { operatorId: record.operatorId, year: numbering.year, next });
            stored = { ...record, noticeNo: `${numbering.prefix}-${numbering.year}-${pad(next)}` };
          } else {
            stored = record;
          }
          tx.create(ref, strip(stored));
          tx.create(keyRef, { recordId: record.id, kind: record.kind, at: record.issuedAt });
          tx.set(markRef, {
            operatorId: record.operatorId,
            plate: k.plate,
            lastRecordId: record.id,
          });
          tx.create(db().collection("auditLog").doc(), strip(audit));
          return { kind: "CREATED", record: stored };
        });
      },
    },
    evidence: {
      async missing(paths) {
        const bucket = getStorage(app()).bucket();
        const found = await Promise.all(paths.map(async (p) => (await bucket.file(p).exists())[0]));
        return paths.filter((_, i) => !found[i]);
      },
    },
    scans: {
      async record(scan) {
        try {
          await db().doc(`scans/${scan.id}`).create(strip(scan));
        } catch (e) {
          if ((e as { code?: number }).code !== 6) throw e; // 6 = ALREADY_EXISTS: a retried scan
        }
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

/** The staff claims on the ID token; anything else (a driver) has none and is refused by the service. */
const callerOf = (auth: { uid: string; token: Record<string, unknown> }): Caller => ({
  uid: auth.uid,
  operatorId: typeof auth.token.operatorId === "string" ? auth.token.operatorId : undefined,
  role: typeof auth.token.role === "string" ? auth.token.role : undefined,
});

/** The officer app asks for a car's status card after confirming a plate. */
export const checkCarStatus = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await checkCar(
    enforcementPorts(),
    callerOf(req.auth),
    (req.data ?? {}) as CheckCarInput,
  );
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  return r.card;
});

/** Book Now (and the first-offence warning). The officer app queues drafts offline and calls this on sync. */
export const issueParkingNotice = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const r = await issueNotice(
    enforcementPorts(),
    callerOf(req.auth),
    (req.data ?? {}) as IssueInput,
  );
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  return { record: r.record, created: r.created };
});
