import { priceSession, type RateTable } from "../domain/pricing";
import { transitionSession } from "../domain/session-state";
import { MINUTE_MS } from "../domain/time";
import { withoutStartAllowances } from "./extend";
import { fail, type Result } from "./result";
import type {
  AuditEntry,
  EndEarlyPorts,
  PaymentRecord,
  RefundRecord,
  SessionRecord,
} from "./types";

export interface EndEarlyInput {
  sessionId: string;
}

export interface EndEarlyResult {
  sessionId: string;
  /** Total being refunded (0 when nothing was unused). */
  refundCents: number;
  /** PENDING means the provider has not confirmed yet; calling again retries it safely. */
  refundStatus: "NONE" | "PENDING" | "SUCCEEDED";
}

/**
 * "End parking early" (design §4.2): only offered when the operator refunds unused time, only while ACTIVE, and
 * only by the driver who paid, since the money goes back to their payment method. The refund is the amount paid
 * minus the price of the time actually used, counting every started billing unit as used (confirmed with the
 * product owner); it is never more than what was paid.
 */
export async function endSessionEarly(
  p: EndEarlyPorts,
  caller: { uid: string },
  input: EndEarlyInput,
): Promise<Result<EndEarlyResult>> {
  if (typeof caller.uid !== "string" || caller.uid === "") {
    return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  }
  const sessionId = String(input?.sessionId ?? "");
  if (sessionId === "" || sessionId.includes("/")) {
    return fail("INVALID_ARGUMENT", "INVALID_SESSION", "sessionId is required");
  }
  const session = await p.sessions.get(sessionId);
  if (!session) return fail("NOT_FOUND", "SESSION_NOT_FOUND", "no such session");
  if (session.payerUid !== caller.uid) {
    return fail(
      "PERMISSION_DENIED",
      "NOT_THE_PAYER",
      "only the driver who paid can end this session",
    );
  }

  // A session already ended early: repeat the call to finish any refund the provider has not confirmed.
  if (session.status === "ENDED") {
    const existing = await p.refunds.forSession(session.id);
    if (existing.length === 0) {
      return fail("FAILED_PRECONDITION", "ALREADY_ENDED", "this session has already ended");
    }
    return settleRefunds(p, session, existing);
  }

  const policies = await p.catalog.getPolicyVersions(session.operatorId);
  const policy = policies.find((x) => x.version === session.policyVersion);
  if (!policy)
    return fail("FAILED_PRECONDITION", "NO_POLICY", "no enforcement policy for this session");
  if (policy.refundOnEarlyEnd !== true) {
    return fail(
      "FAILED_PRECONDITION",
      "EARLY_END_NOT_OFFERED",
      "this car park does not refund unused time",
    );
  }

  const now = p.now();
  const ended = transitionSession(
    session,
    { type: "ENDED_EARLY", refundAllowed: true },
    { policy },
  );
  if (!ended.ok) {
    return fail("FAILED_PRECONDITION", ended.error.reason, ended.error.message);
  }
  if (now >= session.endAt) {
    return fail(
      "FAILED_PRECONDITION",
      "SESSION_ENDING",
      "this session has run out; nothing to refund",
    );
  }

  // Each paid piece (the first stay, then each extension from the end it was priced from) is billed as it was
  // bought, so a unit an extension has already started counts as used.
  const payments = await p.payments.getMany(session.paymentIds);
  const tableCache = new Map<string, RateTable[]>();
  const pieces: { payment: PaymentRecord; refundCents: number; usedCents: number }[] = [];
  let usedMinutes = 0;
  for (const payment of payments) {
    const isExtension = payment.kind === "EXTEND";
    const from = isExtension ? payment.quotedStartAt : session.startAt;
    if (from === undefined) {
      return fail(
        "FAILED_PRECONDITION",
        "PIECE_START_UNKNOWN",
        "an extension has no recorded start",
      );
    }
    const elapsed = Math.min(now - from, payment.durationMinutes * MINUTE_MS);
    let usedCents = 0;
    if (elapsed > 0) {
      const minutes = Math.ceil(elapsed / MINUTE_MS);
      const key = payment.rateTableId;
      if (!tableCache.has(key)) {
        tableCache.set(key, await p.catalog.getRateTableVersions(session.operatorId, key));
      }
      const table = tableCache.get(key)!.find((t) => t.version === payment.rateTableVersion);
      if (!table)
        return fail("FAILED_PRECONDITION", "NO_RATE_TABLE", "rate table version not found");
      const priced = priceSession({
        table: isExtension ? withoutStartAllowances(table) : table,
        vehicleClass: session.vehicleClass,
        startMs: from,
        durationMinutes: minutes,
      });
      if (!priced.ok) return fail("FAILED_PRECONDITION", "PRICING_FAILED", priced.error.message);
      usedCents = Math.min(priced.quote.totalCents, payment.amountCents);
      if (!isExtension) usedMinutes = minutes;
    }
    pieces.push({ payment, usedCents, refundCents: payment.amountCents - usedCents });
  }
  // Newest payment first, so the extension is refunded before the original stay.
  pieces.sort((x, y) => (y.payment.confirmedAt ?? 0) - (x.payment.confirmedAt ?? 0));
  const usedTotal = pieces.reduce((n, x) => n + x.usedCents, 0);
  const refunds: RefundRecord[] = pieces
    .filter((x) => x.refundCents > 0)
    .map((x) => ({
      id: `${session.id}-early-${x.payment.orderId}`,
      operatorId: session.operatorId,
      sessionId: session.id,
      paymentId: x.payment.orderId,
      amountCents: x.refundCents,
      reason: "EARLY_END" as const,
      status: "PENDING" as const,
      requestedBy: caller.uid,
      createdAt: now,
    }));
  const refunded = refunds.reduce((n, r) => n + r.amountCents, 0);

  const next: SessionRecord = { ...session, ...ended.state };
  const audit: AuditEntry = {
    operatorId: session.operatorId,
    actorUid: caller.uid,
    action: "session.endedEarly",
    details: {
      sessionId: session.id,
      paidCents: session.amountCents,
      usedMinutes,
      usedCents: usedTotal,
      refundCents: refunded,
    },
    at: now,
  };
  const applied = await p.sessions.endWithRefunds(
    session.id,
    { status: session.status, endAt: session.endAt },
    next,
    refunds,
    audit,
  );
  if (!applied) {
    return fail("FAILED_PRECONDITION", "SESSION_CHANGED", "the session just changed; try again");
  }
  if (refunds.length === 0) {
    return { ok: true, sessionId: session.id, refundCents: 0, refundStatus: "NONE" };
  }
  return settleRefunds(p, session, refunds);
}

/** Sends every unsettled refund to the provider (idempotent on the refund id) and records the outcome. */
async function settleRefunds(
  p: EndEarlyPorts,
  session: SessionRecord,
  refunds: readonly RefundRecord[],
): Promise<Result<EndEarlyResult>> {
  const total = refunds.reduce((n, r) => n + r.amountCents, 0);
  const todo = refunds.filter((r) => r.status === "PENDING");
  if (todo.length === 0) {
    return { ok: true, sessionId: session.id, refundCents: total, refundStatus: "SUCCEEDED" };
  }
  const payments = await p.payments.getMany(todo.map((r) => r.paymentId));
  let pending = 0;
  for (const r of todo) {
    const payment = payments.find((x) => x.orderId === r.paymentId);
    try {
      if (!payment) throw new Error("payment missing");
      const out = await p.provider.refund(payment, r.amountCents, r.id);
      await p.refunds.settle(r.id, out.providerRef, p.now());
    } catch {
      // Left PENDING: the driver is told it is in progress, and the same call retries it.
      pending++;
    }
  }
  return {
    ok: true,
    sessionId: session.id,
    refundCents: total,
    refundStatus: pending > 0 ? "PENDING" : "SUCCEEDED",
  };
}
