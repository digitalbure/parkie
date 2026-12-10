import { hasModule } from "../domain/entitlements";
import { toPlate } from "../domain/plate";
import { DAY_MS } from "../domain/time";
import { fail, type Result } from "../payments/result";
import { situationFor } from "./situation";
import {
  ISSUING_ROLES,
  type Caller,
  type EnforcementPorts,
  type Gps,
  type ScanMethod,
  type StatusCard,
} from "./types";

export const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const PREVIOUS_NOTICE_DAYS = 90;
const METHODS: readonly ScanMethod[] = ["anpr", "manual"];

export interface CheckCarInput {
  /** Device-generated idempotency key for this scan. */
  scanId: string;
  /** The plate as read (before the officer's confirmation), kept for recognition accuracy tracking. */
  plateRead?: string;
  /** The plate the officer confirmed. */
  plate: string;
  zoneId: string;
  method: ScanMethod;
  confidence?: number;
  deviceId: string;
  gps?: Gps;
}

/** Narrows a caller to operator staff who may work in the field, or says why not. */
export function requireFieldStaff(
  caller: Caller,
): { operatorId: string } | ReturnType<typeof fail> {
  if (typeof caller.uid !== "string" || caller.uid === "") {
    return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  }
  if (
    typeof caller.operatorId !== "string" ||
    caller.operatorId === "" ||
    !(ISSUING_ROLES as readonly string[]).includes(String(caller.role))
  ) {
    return fail("PERMISSION_DENIED", "NOT_FIELD_STAFF", "only officers and managers can do this");
  }
  return { operatorId: caller.operatorId };
}

export const validGps = (g: unknown): g is Gps =>
  typeof g === "object" &&
  g !== null &&
  Number.isFinite((g as Gps).lat) &&
  Number.isFinite((g as Gps).lng) &&
  Math.abs((g as Gps).lat) <= 90 &&
  Math.abs((g as Gps).lng) <= 180;

/**
 * "Check a car": the status card for a confirmed plate (design §7.3). The server works the status out from
 * times, not from stored flags, and logs the scan. Billing state never blocks this: only the module does.
 */
export async function checkCar(
  p: EnforcementPorts,
  caller: Caller,
  input: CheckCarInput,
): Promise<Result<{ card: StatusCard }>> {
  const staff = requireFieldStaff(caller);
  if ("ok" in staff) return staff;
  const { operatorId } = staff;

  if (typeof input.scanId !== "string" || !ID_PATTERN.test(input.scanId)) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_SCAN_ID",
      "scanId must be 8-64 letters, digits, - or _",
    );
  }
  const plate = toPlate(String(input.plate ?? ""));
  if (!plate.ok)
    return fail("INVALID_ARGUMENT", "INVALID_PLATE", `invalid plate (${plate.reason})`);
  if (!METHODS.includes(input.method)) {
    return fail("INVALID_ARGUMENT", "INVALID_METHOD", "method must be anpr or manual");
  }
  if (typeof input.deviceId !== "string" || input.deviceId === "" || input.deviceId.length > 100) {
    return fail("INVALID_ARGUMENT", "INVALID_DEVICE", "deviceId is required");
  }
  if (input.gps !== undefined && !validGps(input.gps)) {
    return fail("INVALID_ARGUMENT", "INVALID_GPS", "gps must be { lat, lng }");
  }
  if (
    input.confidence !== undefined &&
    !(Number.isFinite(input.confidence) && input.confidence >= 0 && input.confidence <= 1)
  ) {
    return fail("INVALID_ARGUMENT", "INVALID_CONFIDENCE", "confidence must be between 0 and 1");
  }

  const zone = await p.catalog.getZone(String(input.zoneId ?? ""));
  // A zone of another operator looks exactly like a zone that does not exist.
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
  const previous = await p.notices.recentForPlate(
    operatorId,
    plate.plate.normalised,
    now - PREVIOUS_NOTICE_DAYS * DAY_MS,
  );
  const card: StatusCard = {
    status: s.status,
    plate: plate.plate.normalised,
    plateDisplay: plate.plate.display,
    zoneId: zone.id,
    overstayId: s.overstayId,
    previousNotices: previous.map((n) => ({
      noticeNo: n.noticeNo,
      offenceCode: n.offenceCode,
      status: n.status,
      issuedAt: n.issuedAt,
    })),
    serverTime: now,
    ...(s.paidUntil !== undefined ? { paidUntil: s.paidUntil } : {}),
    ...(s.minutesOverdue !== undefined ? { minutesOverdue: s.minutesOverdue } : {}),
  };
  await p.scans.record({
    id: `${operatorId}-${input.scanId}`,
    operatorId,
    officerId: caller.uid,
    deviceId: input.deviceId,
    method: input.method,
    plateRead: String(input.plateRead ?? input.plate),
    ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
    confirmedPlate: plate.plate.normalised,
    statusShown: s.status,
    zoneId: zone.id,
    ...(input.gps ? { gps: input.gps } : {}),
    time: now,
  });
  return { ok: true, card };
}
