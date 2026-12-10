import { hasModule } from "../domain/entitlements";
import { priceSession, type RateTable, type VehicleClass } from "../domain/pricing";
import { resolveVersion } from "../domain/versioning";
import {
  MAX_DURATION_MINUTES,
  ORDER_ID,
  startProviderCheckout,
  type CheckoutResult,
} from "./checkout";
import { fail, type Result } from "./result";
import type { CheckoutPorts, PaymentRecord } from "./types";

const MINUTE_MS = 60_000;

export interface ExtendInput {
  /** Client-generated idempotency key, as for checkout. */
  orderId: string;
  sessionId: string;
  durationMinutes: number;
}

/**
 * The extra time is priced as its own stay that begins where the paid time ends (confirmed with the product
 * owner). It therefore gets no second free period and no second minimum charge; only the rate bands, the billing
 * unit and the daily cap apply to it. The rate table in force now is used, and the whole stay is held to the
 * table's maximum.
 */
export function withoutStartAllowances(table: RateTable): RateTable {
  const bare = <T extends object>(rules: T): T => {
    const copy: Record<string, unknown> = { ...rules, freeMinutes: 0 };
    delete copy.minStayMinutes;
    delete copy.maxStayMinutes;
    return copy as T;
  };
  const out = bare(table);
  if (table.classOverrides) {
    out.classOverrides = Object.fromEntries(
      Object.entries(table.classOverrides).map(([k, v]) => [k, bare(v ?? {})]),
    );
  }
  return out;
}

const maxStayFor = (table: RateTable, vc: VehicleClass): number | undefined =>
  table.classOverrides?.[vc]?.maxStayMinutes ?? table.maxStayMinutes;

/**
 * "Extend": the server prices the added time, records a PENDING payment of kind EXTEND against the session and
 * asks the provider for a checkout. The session's end only moves when the payment is confirmed. Any signed-in
 * driver may extend any running session, as any driver may pay for any plate.
 */
export async function createExtensionCheckout(
  p: CheckoutPorts,
  caller: { uid: string },
  input: ExtendInput,
): Promise<Result<CheckoutResult>> {
  if (typeof caller.uid !== "string" || caller.uid === "") {
    return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  }
  if (typeof input.orderId !== "string" || !ORDER_ID.test(input.orderId)) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_ORDER_ID",
      "orderId must be 8-64 letters, digits, - or _",
    );
  }
  const minutes = input.durationMinutes;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_DURATION_MINUTES) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_DURATION",
      "durationMinutes must be a whole number of minutes",
    );
  }
  const sessionId = String(input.sessionId ?? "");
  if (sessionId === "" || sessionId.includes("/")) {
    return fail("INVALID_ARGUMENT", "INVALID_SESSION", "sessionId is required");
  }

  const existing = await p.payments.get(input.orderId);
  if (existing) {
    const same =
      existing.kind === "EXTEND" &&
      existing.ownerUserId === caller.uid &&
      existing.targetSessionId === sessionId &&
      existing.durationMinutes === minutes;
    if (!same)
      return fail("ALREADY_EXISTS", "ORDER_ID_IN_USE", "this orderId belongs to another request");
    if (existing.status === "PENDING" && !existing.providerRef && !existing.checkoutUrl) {
      return startProviderCheckout(p, existing);
    }
    return {
      ok: true,
      payment: existing,
      checkout: { providerRef: existing.providerRef, url: existing.checkoutUrl },
    };
  }

  const session = await p.sessions.get(sessionId);
  if (!session) return fail("NOT_FOUND", "SESSION_NOT_FOUND", "no such session");
  const now = p.now();
  if ((session.status !== "ACTIVE" && session.status !== "EXPIRING") || session.endAt <= now) {
    return fail(
      "FAILED_PRECONDITION",
      "SESSION_NOT_EXTENDABLE",
      "this session has ended; start a new one instead",
    );
  }

  const zone = await p.catalog.getZone(session.zoneId);
  if (!zone || !zone.published || zone.operatorId !== session.operatorId) {
    return fail("FAILED_PRECONDITION", "ZONE_NOT_AVAILABLE", "this zone is not accepting payments");
  }
  const entitlements = await p.catalog.getEntitlements(session.operatorId);
  if (!entitlements || !hasModule(entitlements, "core")) {
    return fail(
      "FAILED_PRECONDITION",
      "OPERATOR_NOT_AVAILABLE",
      "this car park is not accepting payments",
    );
  }
  const versions = await p.catalog.getRateTableVersions(zone.operatorId, zone.rateTableId);
  const table = resolveVersion(versions, now);
  if (!table)
    return fail("FAILED_PRECONDITION", "NO_RATE_TABLE", "this zone has no rates in force");

  const paidMinutes = Math.round((session.endAt - session.startAt) / MINUTE_MS);
  const max = maxStayFor(table, session.vehicleClass);
  if (max !== undefined && paidMinutes + minutes > max) {
    return fail(
      "FAILED_PRECONDITION",
      "MAX_STAY_EXCEEDED",
      `the whole stay cannot exceed ${max} minutes`,
    );
  }

  const priced = priceSession({
    table: withoutStartAllowances(table),
    vehicleClass: session.vehicleClass,
    startMs: session.endAt,
    durationMinutes: minutes,
  });
  if (!priced.ok) return fail("FAILED_PRECONDITION", "PRICING_FAILED", priced.error.message);
  if (priced.quote.totalCents <= 0) {
    return fail("FAILED_PRECONDITION", "NOTHING_TO_PAY", "this time is free; no payment is needed");
  }

  const payment: PaymentRecord = {
    orderId: input.orderId,
    operatorId: session.operatorId,
    provider: p.provider.name,
    status: "PENDING",
    kind: "EXTEND",
    targetSessionId: session.id,
    quotedStartAt: session.endAt,
    amountCents: priced.quote.totalCents,
    ownerUserId: caller.uid,
    plate: session.plate,
    plateDisplay: session.plateDisplay,
    zoneId: session.zoneId,
    vehicleClass: session.vehicleClass,
    durationMinutes: minutes,
    rateTableId: priced.quote.rateTableId,
    rateTableVersion: priced.quote.rateTableVersion,
    createdAt: now,
  };
  if (!(await p.payments.createPending(payment))) {
    return fail("ALREADY_EXISTS", "ORDER_ID_IN_USE", "this orderId was just used");
  }
  return startProviderCheckout(p, payment);
}
