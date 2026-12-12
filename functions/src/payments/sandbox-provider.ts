import { createHmac, timingSafeEqual } from "node:crypto";
import type { PaymentRecord, ProviderCallback, ProviderCheckout } from "./types";

/**
 * A simulated payment provider for development and staging (no vendor, no money). It signs callbacks with
 * HMAC-SHA256 over the raw body using a shared secret, the same shape real providers use, so the callback
 * path (verify, then process once) is exercised end to end. Never enabled in production.
 */

export const SANDBOX_PROVIDER = "sandbox";
export const SIGNATURE_HEADER = "x-parkie-signature";

export function signBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export async function createSandboxCheckout(order: { orderId: string }): Promise<ProviderCheckout> {
  return { providerRef: `sandbox-${order.orderId}` };
}

/** The sandbox refunds instantly and is idempotent on the refund id by construction. */
export async function createSandboxRefund(
  _payment: PaymentRecord,
  _amountCents: number,
  refundId: string,
): Promise<{ providerRef: string }> {
  return { providerRef: `sandbox-refund-${refundId}` };
}

export type ParseResult = { ok: true; callback: ProviderCallback } | { ok: false; reason: string };

/** Verifies the signature first, then parses; nothing in the body is trusted before the signature checks out. */
export function parseSandboxCallback(
  rawBody: string,
  signature: string | undefined,
  secret: string,
): ParseResult {
  if (secret === "") return { ok: false, reason: "NO_SECRET" };
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature))
    return { ok: false, reason: "BAD_SIGNATURE" };
  const expected = Buffer.from(signBody(rawBody, secret), "hex");
  const given = Buffer.from(signature, "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "BAD_JSON" };
  }
  const b = body as Record<string, unknown>;
  const money = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (
    typeof b.orderId !== "string" ||
    typeof b.providerRef !== "string" ||
    (b.outcome !== "SUCCESS" && b.outcome !== "FAILED") ||
    !money(b.amountCents) ||
    (b.feesCents !== undefined && !money(b.feesCents))
  ) {
    return { ok: false, reason: "BAD_PAYLOAD" };
  }
  return {
    ok: true,
    callback: {
      orderId: b.orderId,
      providerRef: b.providerRef,
      outcome: b.outcome,
      amountCents: b.amountCents as number,
      feesCents: b.feesCents as number | undefined,
    },
  };
}
