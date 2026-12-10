import { computeEntitlements } from "../domain/entitlements";
import { createPolicy } from "../domain/policy";
import type { EnforcementPolicy } from "../domain/policy";
import type { OffenceRecord } from "../domain/notice-state";
import type { AuditEntry, SessionRecord } from "../payments/types";
import { fitsHistory } from "./issue-notice";
import type {
  EnforcementPorts,
  IssueOutcome,
  NoticeRecord,
  ScanRecord,
  StoredRecord,
} from "./types";

export const T0 = Date.parse("2026-12-10T09:00:00+12:00");
export const MIN = 60_000;

export const policy = (over: Partial<EnforcementPolicy> = {}, version = 1): EnforcementPolicy => ({
  ...createPolicy({
    id: "pol",
    operatorId: "opA",
    version,
    effectiveFrom: 0,
    operatorType: "council",
    carGoneAction: "cancel",
    overrides: {
      offenceCodes: [{ code: "OVERSTAY", description: "Overstay", penaltyCents: 2000 }],
    },
  }),
  ...over,
});

export const session = (over: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    id: "order-0001",
    operatorId: "opA",
    zoneId: "z1",
    plate: "LT1234",
    plateDisplay: "LT 1234",
    vehicleClass: "car",
    status: "ACTIVE",
    startAt: T0 - 60 * MIN,
    endAt: T0 + 30 * MIN,
    delayedBooking: "NONE",
    amountCents: 150,
    paymentIds: ["order-0001"],
    ownerUserId: null,
    payerUid: "d1",
    policyVersion: 1,
    rateTableId: "rt1",
    rateTableVersion: 1,
    createdAt: T0 - 60 * MIN,
    ...over,
  }) as SessionRecord;

export function makeWorld() {
  const w = {
    time: T0,
    sessions: [] as SessionRecord[],
    policies: [policy()],
    vehicles: new Map<string, { ownerUserId: string | null }>([
      ["LT1234", { ownerUserId: "owner1" }],
    ]),
    zones: new Map([
      ["z1", { id: "z1", operatorId: "opA", published: true, rateTableId: "rt1" }],
      ["zB", { id: "zB", operatorId: "opB", published: true, rateTableId: "rt1" }],
    ]),
    entitlements: computeEntitlements(
      { operatorId: "opA", plan: "starter", addOns: [], status: "active" },
      T0,
    ) as ReturnType<typeof computeEntitlements> | undefined,
    prefix: undefined as string | undefined,
    scans: new Map<string, ScanRecord>(),
    records: new Map<string, StoredRecord>(),
    keys: new Set<string>(),
    counters: new Map<string, number>(),
    audit: [] as AuditEntry[],
    /** Uploaded evidence objects. `null` means every path counts as uploaded. */
    uploaded: null as Set<string> | null,
  };
  const ports: EnforcementPorts = {
    now: () => w.time,
    catalog: {
      async getZone(id) {
        return w.zones.get(id);
      },
      async getEntitlements() {
        return w.entitlements;
      },
      async getPolicyVersions() {
        return w.policies;
      },
      async getVehicle(plate) {
        return w.vehicles.get(plate);
      },
      async getNoticePrefix() {
        return w.prefix;
      },
    },
    sessions: {
      async latestForPlate(op, zone, plate) {
        return w.sessions
          .filter((s) => s.operatorId === op && s.zoneId === zone && s.plate === plate)
          .sort((a, b) => b.endAt - a.endAt)[0];
      },
    },
    notices: {
      async get(id) {
        return w.records.get(id);
      },
      async recentForPlate(op, plate, since) {
        return [...w.records.values()].filter(
          (r): r is NoticeRecord =>
            r.kind === "NOTICE" && r.operatorId === op && r.plate === plate && r.issuedAt >= since,
        );
      },
      async history(op, plate): Promise<OffenceRecord[]> {
        return [...w.records.values()]
          .filter((r) => r.operatorId === op && r.plate === plate)
          .map((r) => ({ plate, outcome: r.kind === "NOTICE" ? r.status : ("WARNING" as const) }));
      },
      async issue(record, numbering, audit, guard): Promise<IssueOutcome> {
        const mine = w.records.get(record.id);
        if (mine) return { kind: "EXISTS", record: mine };
        const k = record.key;
        const key = `${record.operatorId}_${k.plate}_${k.zoneId}_${k.overstayId}`;
        if (w.keys.has(key)) return { kind: "DUPLICATE" };
        if (guard?.firstOffenceWarning) {
          const history = [...w.records.values()]
            .filter((r) => r.operatorId === record.operatorId && r.plate === k.plate)
            .map((r) => ({
              plate: k.plate,
              outcome: r.kind === "NOTICE" ? r.status : ("WARNING" as const),
            }));
          const fits = fitsHistory(record.kind, history, k.plate);
          if (!fits.ok) return { kind: "HISTORY_CHANGED", firstOffence: fits.firstOffence };
        }
        let stored: StoredRecord;
        if (record.kind === "NOTICE") {
          const ck = `${record.operatorId}_${numbering.year}`;
          const next = (w.counters.get(ck) ?? 0) + 1;
          w.counters.set(ck, next);
          stored = {
            ...record,
            noticeNo: `${numbering.prefix}-${numbering.year}-${String(next).padStart(6, "0")}`,
          };
        } else stored = record;
        w.records.set(record.id, stored);
        w.keys.add(key);
        w.audit.push(audit);
        return { kind: "CREATED", record: stored };
      },
    },
    evidence: {
      async missing(paths) {
        return w.uploaded ? paths.filter((x) => !w.uploaded!.has(x)) : [];
      },
    },
    scans: {
      async record(scan) {
        if (!w.scans.has(scan.id)) w.scans.set(scan.id, scan);
      },
    },
  };
  return { w, ports };
}

export const officer = { uid: "off1", operatorId: "opA", role: "officer" };
