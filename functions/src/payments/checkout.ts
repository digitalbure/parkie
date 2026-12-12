import { hasModule } from "../domain/entitlements";
import { toPlate } from "../domain/plate";
import { VEHICLE_CLASSES, priceSession, type VehicleClass } from "../domain/pricing";
import { resolveVersion } from "../domain/versioning";
import { identityGate } from "../registration/routing";
import { fail, type Result } from "./result";
import type { CheckoutPorts, PaymentRecord, ProviderCheckout } from "./types";

/** A sanity ceiling; the rate table's own max stay applies as well. */
export const MAX_DURATION_MINUTES = 7 * 24 * 60;

export const ORDER_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface CheckoutInput {
  /** Client-generated idempotency key (UUID): a retried request with the same id returns the same order. */
  orderId: string;
  plate: string;
  zoneId: string;
  durationMinutes: number;
  vehicleClass?: string;
}

export interface CheckoutResult {
  payment: PaymentRecord;
  checkout: ProviderCheckout;
}

const isVehicleClass = (v: unknown): v is VehicleClass =>
  typeof v === "string" && (VEHICLE_CLASSES as readonly string[]).includes(v);

/**
 * "Pay": the server prices the session (the client never sends an amount), records a PENDING payment keyed by
 * orderId, and asks the provider for a checkout. The session only starts when the payment is confirmed.
 * Any signed-in driver may pay for any valid plate (plate-first).
 */
export async function createCheckout(
  p: CheckoutPorts,
  caller: { uid: string },
  input: CheckoutInput,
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
  const plate = toPlate(String(input.plate ?? ""));
  if (!plate.ok)
    return fail("INVALID_ARGUMENT", "INVALID_PLATE", `invalid plate (${plate.reason})`);
  const vehicleClass = input.vehicleClass ?? "car";
  if (!isVehicleClass(vehicleClass)) {
    return fail("INVALID_ARGUMENT", "UNKNOWN_VEHICLE_CLASS", "unknown vehicle class");
  }
  const minutes = input.durationMinutes;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_DURATION_MINUTES) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_DURATION",
      "durationMinutes must be a whole number of minutes",
    );
  }

  // Idempotent retry: the same driver repeating the same order gets the same order back.
  const existing = await p.payments.get(input.orderId);
  if (existing) {
    const same =
      existing.ownerUserId === caller.uid &&
      existing.plate === plate.plate.normalised &&
      existing.zoneId === input.zoneId &&
      existing.durationMinutes === minutes &&
      existing.vehicleClass === vehicleClass;
    if (!same)
      return fail("ALREADY_EXISTS", "ORDER_ID_IN_USE", "this orderId belongs to another request");
    // A crash after the order was stored but before the provider answered leaves no checkout behind:
    // ask the provider again (it is keyed by orderId) and keep the result.
    if (existing.status === "PENDING" && !existing.providerRef && !existing.checkoutUrl) {
      return startProviderCheckout(p, existing);
    }
    return {
      ok: true,
      payment: existing,
      checkout: { providerRef: existing.providerRef, url: existing.checkoutUrl },
    };
  }

  const zone = await p.catalog.getZone(String(input.zoneId ?? ""));
  if (!zone || !zone.published) return fail("NOT_FOUND", "ZONE_NOT_FOUND", "no such zone");
  const entitlements = await p.catalog.getEntitlements(zone.operatorId);
  if (!entitlements || !hasModule(entitlements, "core")) {
    return fail(
      "FAILED_PRECONDITION",
      "OPERATOR_NOT_AVAILABLE",
      "this car park is not accepting payments",
    );
  }

  if (p.identity) {
    const settings = await p.identity.getSettings();
    if (settings.requireIdentityForSecondSession) {
      const [status, paid] = await Promise.all([
        p.identity.getIdentityStatus(caller.uid),
        p.identity.countPaidSessions(caller.uid),
      ]);
      const gate = identityGate(settings, status ? { identityStatus: status } : undefined, paid);
      if (!gate.allowed) {
        return fail(
          "FAILED_PRECONDITION",
          gate.reason,
          "verify your identity before starting another session",
        );
      }
    }
  }

  const now = p.now();
  const versions = await p.catalog.getRateTableVersions(zone.operatorId, zone.rateTableId);
  const table = resolveVersion(versions, now);
  if (!table)
    return fail("FAILED_PRECONDITION", "NO_RATE_TABLE", "this zone has no rates in force");

  const open = await p.sessions.findOpen(zone.operatorId, zone.id, plate.plate.normalised);
  if (open) {
    return fail(
      "FAILED_PRECONDITION",
      "SESSION_ALREADY_ACTIVE",
      "this plate already has a session here; extend it instead",
    );
  }

  const priced = priceSession({ table, vehicleClass, startMs: now, durationMinutes: minutes });
  if (!priced.ok) {
    const reason =
      priced.error.code === "MAX_STAY_EXCEEDED" ? "MAX_STAY_EXCEEDED" : "PRICING_FAILED";
    return fail("FAILED_PRECONDITION", reason, priced.error.message);
  }
  if (priced.quote.totalCents <= 0) {
    return fail("FAILED_PRECONDITION", "NOTHING_TO_PAY", "this stay is free; no payment is needed");
  }

  const payment: PaymentRecord = {
    orderId: input.orderId,
    operatorId: zone.operatorId,
    provider: p.provider.name,
    status: "PENDING",
    amountCents: priced.quote.totalCents,
    ownerUserId: caller.uid,
    plate: plate.plate.normalised,
    plateDisplay: plate.plate.display,
    zoneId: zone.id,
    vehicleClass,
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

export async function startProviderCheckout(
  p: CheckoutPorts,
  order: PaymentRecord,
): Promise<{ ok: true; payment: PaymentRecord; checkout: ProviderCheckout }> {
  const checkout = await p.provider.createCheckout(order);
  const payment = { ...order };
  if (checkout.providerRef !== undefined || checkout.url !== undefined) {
    await p.payments.setCheckout(order.orderId, checkout);
    if (checkout.providerRef !== undefined) payment.providerRef = checkout.providerRef;
    if (checkout.url !== undefined) payment.checkoutUrl = checkout.url;
  }
  return { ok: true, payment, checkout };
}
