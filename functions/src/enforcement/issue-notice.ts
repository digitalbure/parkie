import { hasModule } from "../domain/entitlements";
import {
  isFirstOffence,
  transitionNotice,
  MIN_EVIDENCE_PHOTOS,
  type OffenceRecord,
} from "../domain/notice-state";
import { toPlate } from "../domain/plate";
import { fijiLocal } from "../domain/time";
import { fail, type Failure, type Result } from "../payments/result";
import type { AuditEntry } from "../payments/types";
import { ID_PATTERN, requireFieldStaff, validGps } from "./check-car";
import { situationFor } from "./situation";
import type {
  Caller,
  EnforcementPorts,
  Gps,
  NewRecord,
  NoticeKind,
  StoredRecord,
  WarningRecord,
} from "./types";

const MAX_PHOTOS = 10;
const MAX_NOTE = 500;

export interface IssueInput {
  /** Device-generated idempotency key: a retried or re-synced draft is the same notice. */
  draftId: string;
  kind?: NoticeKind;
  plate: string;
  zoneId: string;
  offenceCode: string;
  /** Cloud Storage paths under `evidence/<operatorId>/`: plate photo, context photo, more. */
  photos: string[];
  /** The officer confirmed the plate read. A notice is never issued from an unconfirmed read. */
  plateConfirmed: boolean;
  note?: string;
  /** The device clock when the evidence was taken (kept as evidence; the server's receipt time decides). */
  capturedAt: number;
  gps: Gps;
  deviceId: string;
}

const defaultPrefix = (operatorId: string): string =>
  operatorId
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 4) || "N";

const bad = (reason: string, message: string): Failure => fail("INVALID_ARGUMENT", reason, message);

/**
 * "Book Now" and the first-offence warning. The server checks everything again: the officer's phone only
 * collected the evidence. Issued under the policy in force at the server's receipt time, which also decides
 * whether the driver paid first (design §10.4: a server timestamp decides).
 */
export async function issueNotice(
  p: EnforcementPorts,
  caller: Caller,
  input: IssueInput,
): Promise<Result<{ record: StoredRecord; created: boolean }>> {
  const staff = requireFieldStaff(caller);
  if ("ok" in staff) return staff;
  const { operatorId } = staff;

  if (typeof input.draftId !== "string" || !ID_PATTERN.test(input.draftId)) {
    return bad("INVALID_DRAFT_ID", "draftId must be 8-64 letters, digits, - or _");
  }
  const kind: NoticeKind = input.kind ?? "NOTICE";
  if (kind !== "NOTICE" && kind !== "WARNING")
    return bad("INVALID_KIND", "kind must be NOTICE or WARNING");
  const plate = toPlate(String(input.plate ?? ""));
  if (!plate.ok) return bad("INVALID_PLATE", `invalid plate (${plate.reason})`);
  if (typeof input.offenceCode !== "string" || input.offenceCode === "") {
    return bad("INVALID_OFFENCE_CODE", "offenceCode is required");
  }
  if (typeof input.plateConfirmed !== "boolean") {
    return bad("INVALID_PLATE_CONFIRMED", "plateConfirmed must be true or false");
  }
  const photos = input.photos;
  const photoPath = new RegExp(
    `^evidence/${operatorId.replace(/[^A-Za-z0-9_-]/g, "")}/[A-Za-z0-9_./-]+$`,
  );
  if (
    !Array.isArray(photos) ||
    photos.length > MAX_PHOTOS ||
    new Set(photos).size !== photos.length ||
    !photos.every((x) => typeof x === "string" && photoPath.test(x) && !x.includes(".."))
  ) {
    return bad(
      "INVALID_PHOTOS",
      `photos must be up to ${MAX_PHOTOS} distinct storage paths under evidence/${operatorId}/`,
    );
  }
  if (!Number.isFinite(input.capturedAt) || input.capturedAt <= 0) {
    return bad("INVALID_CAPTURED_AT", "capturedAt must be the device time in ms");
  }
  if (!validGps(input.gps)) return bad("INVALID_GPS", "gps must be { lat, lng }");
  if (typeof input.deviceId !== "string" || input.deviceId === "" || input.deviceId.length > 100) {
    return bad("INVALID_DEVICE", "deviceId is required");
  }
  if (
    input.note !== undefined &&
    (typeof input.note !== "string" || input.note.length > MAX_NOTE)
  ) {
    return bad("INVALID_NOTE", `note must be text of at most ${MAX_NOTE} characters`);
  }

  const id = `${operatorId}-${input.draftId}`;
  // A retry of a stored draft returns it as it was, even if things have moved on since (the driver paid, say).
  const stored = await p.notices.get(id);
  if (stored) {
    const same =
      stored.officerId === caller.uid &&
      stored.plate === plate.plate.normalised &&
      stored.zoneId === String(input.zoneId) &&
      stored.kind === kind;
    if (!same)
      return fail("ALREADY_EXISTS", "DRAFT_ID_IN_USE", "this draftId belongs to another draft");
    return { ok: true, record: stored, created: false };
  }

  const zone = await p.catalog.getZone(String(input.zoneId ?? ""));
  if (!zone || zone.operatorId !== operatorId)
    return fail("NOT_FOUND", "ZONE_NOT_FOUND", "no such zone");
  const entitlements = await p.catalog.getEntitlements(operatorId);
  if (!entitlements || !hasModule(entitlements, "core")) {
    return fail(
      "FAILED_PRECONDITION",
      "MODULE_NOT_AVAILABLE",
      "this operator cannot use enforcement",
    );
  }

  const now = p.now();
  const s = await situationFor(p, operatorId, zone.id, plate.plate.normalised, now);
  if (s.status === "VALID" || s.status === "EXPIRING") {
    return fail(
      "FAILED_PRECONDITION",
      "SESSION_VALID",
      "this car has a paid session; nothing to issue",
    );
  }
  if (s.status === "GRACE") {
    return fail(
      "FAILED_PRECONDITION",
      "DELAYED_BOOKING_OPEN",
      "a delayed booking is running for this car",
    );
  }
  const policy = s.policy;
  if (!policy) return fail("FAILED_PRECONDITION", "NO_POLICY", "no enforcement policy in force");

  // The paths only prove a format. Every photo must really be uploaded before a notice rests on it.
  const missing = await p.evidence.missing([...photos]);
  if (missing.length > 0) {
    return fail(
      "FAILED_PRECONDITION",
      "EVIDENCE_NOT_UPLOADED",
      `${missing.length} evidence photo(s) have not been uploaded`,
    );
  }

  const vehicle = await p.catalog.getVehicle(plate.plate.normalised);
  const key = { plate: plate.plate.normalised, zoneId: zone.id, overstayId: s.overstayId };
  const history = policy.firstOffenceWarning
    ? await p.notices.history(operatorId, plate.plate.normalised)
    : undefined;
  const base = {
    id,
    operatorId,
    plate: plate.plate.normalised,
    plateDisplay: plate.plate.display,
    zoneId: zone.id,
    ownerUserId: vehicle?.ownerUserId ?? null,
    officerId: caller.uid,
    deviceId: input.deviceId,
    gps: input.gps,
    photos: [...photos],
    ...(input.note !== undefined ? { note: input.note } : {}),
    capturedAt: input.capturedAt,
  };

  let record: NewRecord;
  let audit: AuditEntry;
  if (kind === "WARNING") {
    if (!policy.firstOffenceWarning || !history || !isFirstOffence(history, key.plate)) {
      return fail(
        "FAILED_PRECONDITION",
        "WARNING_NOT_ALLOWED",
        "a warning needs an operator that allows it and a plate with no earlier offence",
      );
    }
    if (!input.plateConfirmed) {
      return fail(
        "FAILED_PRECONDITION",
        "PLATE_NOT_CONFIRMED",
        "confirm the plate before a warning",
      );
    }
    if (photos.length < MIN_EVIDENCE_PHOTOS) {
      return fail(
        "FAILED_PRECONDITION",
        "INSUFFICIENT_EVIDENCE",
        `at least ${MIN_EVIDENCE_PHOTOS} photos are required`,
      );
    }
    if (!policy.offenceCodes.some((c) => c.code === input.offenceCode)) {
      return bad("UNKNOWN_OFFENCE_CODE", `unknown offence code ${input.offenceCode}`);
    }
    const warning: WarningRecord = {
      ...base,
      kind: "WARNING",
      key,
      offenceCode: input.offenceCode,
      policyVersion: policy.version,
      issuedAt: now,
      timeline: [{ at: now, event: "WARNING_ISSUED", by: caller.uid }],
    };
    record = warning;
    audit = {
      operatorId,
      actorUid: caller.uid,
      action: "warning.issued",
      details: { id, plate: key.plate, zoneId: zone.id, offenceCode: input.offenceCode },
      at: now,
    };
  } else {
    const r = transitionNotice(
      undefined,
      {
        type: "SUBMITTED",
        now,
        key,
        offenceCode: input.offenceCode,
        photoCount: photos.length,
        plateConfirmed: input.plateConfirmed,
      },
      { policy, existingNotices: [], ...(history ? { offenceHistory: history } : {}) },
    );
    if (!r.ok) {
      const code = r.error.code === "INVALID_EVENT" ? "INVALID_ARGUMENT" : "FAILED_PRECONDITION";
      return fail(code, r.error.reason, r.error.message);
    }
    record = {
      ...base,
      ...r.state,
      kind: "NOTICE",
      timeline: [{ at: now, event: "ISSUED", by: caller.uid }],
    };
    audit = {
      operatorId,
      actorUid: caller.uid,
      action: "notice.issued",
      details: {
        id,
        plate: key.plate,
        zoneId: zone.id,
        offenceCode: input.offenceCode,
        amountCents: r.state.amountCents,
      },
      at: now,
    };
  }

  const configured = await p.catalog.getNoticePrefix(operatorId);
  const prefix =
    configured && /^[A-Z0-9]{1,8}$/.test(configured) ? configured : defaultPrefix(operatorId);
  const out = await p.notices.issue(
    record,
    { prefix, year: fijiLocal(now).date.slice(0, 4) },
    audit,
    { firstOffenceWarning: policy.firstOffenceWarning },
  );
  if (out.kind === "HISTORY_CHANGED") {
    // Another officer recorded an offence for this plate between our read and the write.
    return out.firstOffence
      ? fail(
          "FAILED_PRECONDITION",
          "FIRST_OFFENCE_WARNING",
          "first offence: issue a warning instead of a penalty notice",
        )
      : fail(
          "FAILED_PRECONDITION",
          "WARNING_NOT_ALLOWED",
          "the plate has an earlier offence, so a warning is no longer allowed",
        );
  }
  if (out.kind === "DUPLICATE") {
    return fail(
      "ALREADY_EXISTS",
      "DUPLICATE_NOTICE",
      "a notice or warning for this plate, zone and overstay already exists",
    );
  }
  return { ok: true, record: out.record, created: out.kind === "CREATED" };
}

/**
 * Whether a record still fits the plate's history. Shared by the transaction in the Firebase adapter and the test
 * fake, so both apply one rule. Only meaningful when the policy gives a first-offence warning.
 */
export function fitsHistory(
  kind: "NOTICE" | "WARNING",
  history: readonly OffenceRecord[],
  plate: string,
): { ok: true } | { ok: false; firstOffence: boolean } {
  const first = isFirstOffence(history, plate);
  const ok = kind === "WARNING" ? first : !first;
  return ok ? { ok: true } : { ok: false, firstOffence: first };
}
