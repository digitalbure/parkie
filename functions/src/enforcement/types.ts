import type { Entitlements } from "../domain/entitlements";
import type { NoticeState, OffenceRecord } from "../domain/notice-state";
import type { EnforcementPolicy } from "../domain/policy";
import type { AuditEntry, SessionRecord, ZoneInfo } from "../payments/types";

/**
 * Enforcement: checking a car and issuing a notice or warning (design §7, §10, §13). Server-side only: the
 * officer app asks, the server decides, and clients never write notices.
 */

export const ISSUING_ROLES = ["officer", "supervisor", "admin"] as const;

/** The signed-in caller as read from the ID token claims (operator staff carry { operatorId, role }). */
export interface Caller {
  uid: string;
  operatorId?: string;
  role?: string;
}

export type ScanMethod = "anpr" | "manual";

export interface Gps {
  lat: number;
  lng: number;
}

/** What the officer sees after confirming a plate (design §7.3). Permit/exempt and flagged come later. */
export type CardStatus =
  "VALID" | "EXPIRING" | "EXPIRED" | "GRACE" | "NO_SESSION" | "UNREGISTERED_PLATE";

export interface PreviousNotice {
  noticeNo: string;
  offenceCode: string;
  status: NoticeState["status"];
  issuedAt: number;
}

export interface StatusCard {
  status: CardStatus;
  plate: string;
  plateDisplay: string;
  zoneId: string;
  /** Paid-until, when a session exists. */
  paidUntil?: number;
  /** EXPIRED only: whole minutes past the end. */
  minutesOverdue?: number;
  /** The session (or overstay) this card is about; the key for a notice. */
  overstayId: string;
  previousNotices: PreviousNotice[];
  serverTime: number;
}

/** `scans/{id}` */
export interface ScanRecord {
  id: string;
  operatorId: string;
  officerId: string;
  deviceId: string;
  method: ScanMethod;
  plateRead: string;
  confidence?: number;
  confirmedPlate: string;
  statusShown: CardStatus;
  zoneId: string;
  gps?: Gps;
  /** Server receipt time. */
  time: number;
}

export type NoticeKind = "NOTICE" | "WARNING";

/** What both kinds carry. The id is `<operatorId>-<draftId>`, so a retried draft is the same record. */
export interface EvidenceFields {
  id: string;
  operatorId: string;
  plate: string;
  plateDisplay: string;
  zoneId: string;
  /** The vehicle's registered owner, stamped by the server (null while the plate is unregistered). */
  ownerUserId: string | null;
  officerId: string;
  deviceId: string;
  gps: Gps;
  photos: string[];
  note?: string;
  /** The officer's device clock when the evidence was taken. Evidence only: the server time decides. */
  capturedAt: number;
  timeline: { at: number; event: string; by: string }[];
}

/** `notices/{id}` */
export interface NoticeRecord extends NoticeState, EvidenceFields {
  kind: "NOTICE";
  /** Per-operator sequence, `PREFIX-YYYY-000123`. */
  noticeNo: string;
  /** Set when the penalty is paid: the confirmed notice payment and the server time. */
  paymentId?: string;
  paidAt?: number;
}

/** `warnings/{id}`: a first-offence warning (§7.3). Not a notice: no number, no amount, nothing to pay. */
export interface WarningRecord extends EvidenceFields {
  kind: "WARNING";
  key: NoticeState["key"];
  offenceCode: string;
  policyVersion: number;
  issuedAt: number;
}

/** A notice as handed to the store, before the number is allocated. */
export type NewNotice = Omit<NoticeRecord, "noticeNo">;
export type NewRecord = NewNotice | WarningRecord;
export type StoredRecord = NoticeRecord | WarningRecord;

export type IssueOutcome =
  | { kind: "CREATED"; record: StoredRecord }
  /** The same draft was already stored (a retry): its record, untouched. */
  | { kind: "EXISTS"; record: StoredRecord }
  /** Another notice or warning already covers this plate, zone and overstay. */
  | { kind: "DUPLICATE" }
  /**
   * The plate's history, read inside the transaction, no longer fits the record: a warning needs a first
   * offence and a notice must not be a first offence (when the policy gives a warning). Another officer got in first.
   */
  | { kind: "HISTORY_CHANGED"; firstOffence: boolean };

export interface EnforcementPorts {
  now(): number;
  catalog: {
    getZone(zoneId: string): Promise<ZoneInfo | undefined>;
    getEntitlements(operatorId: string): Promise<Entitlements | undefined>;
    getPolicyVersions(operatorId: string): Promise<EnforcementPolicy[]>;
    /** The registered vehicle for a plate, if any; `ownerUserId` is null when no driver has claimed it. */
    getVehicle(plate: string): Promise<{ ownerUserId: string | null } | undefined>;
    /** The operator's notice number prefix, if it set one. */
    getNoticePrefix(operatorId: string): Promise<string | undefined>;
  };
  sessions: {
    /** The plate's most recent session in this zone, whatever its status. */
    latestForPlate(
      operatorId: string,
      zoneId: string,
      plate: string,
    ): Promise<SessionRecord | undefined>;
  };
  notices: {
    get(id: string): Promise<StoredRecord | undefined>;
    recentForPlate(operatorId: string, plate: string, sinceMs: number): Promise<NoticeRecord[]>;
    /** Every earlier outcome for the plate at this operator, across zones, with no time window. */
    history(operatorId: string, plate: string): Promise<OffenceRecord[]>;
    /**
     * Atomic: allocates the number (notices only), writes the record, and claims the overstay key so a second
     * notice for the same plate, zone and overstay cannot be stored. Idempotent on the record id. Also appends
     * the audit entry in the same transaction.
     */
    issue(
      record: NewRecord,
      numbering: { prefix: string; year: string },
      audit: AuditEntry,
      /** With the first-offence rule on, the plate's history is rechecked inside the transaction. */
      guard?: { firstOffenceWarning: boolean },
    ): Promise<IssueOutcome>;
  };
  evidence: {
    /** Of these storage paths, the ones with no uploaded object. */
    missing(paths: string[]): Promise<string[]>;
  };
  scans: {
    /** Idempotent on the scan id. */
    record(scan: ScanRecord): Promise<void>;
  };
}
