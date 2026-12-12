import { reminderTimes, type EnforcementPolicy } from "../domain/policy";
import { transitionSession } from "../domain/session-state";
import { MINUTE_MS } from "../domain/time";
import { resolveVersion } from "../domain/versioning";
import { fail, type Result } from "./result";
import type {
  ConfirmOutcome,
  ConfirmPorts,
  PaymentRecord,
  ProviderCallback,
  ScheduledJob,
  SessionRecord,
} from "./types";

/** Ticks fire a second after the instant, because a session expires strictly after its end time. */
const TICK_DELAY_MS = 1000;

/** The jobs for a session: expiry reminders, the "expiring" tick, and the expiry tick. Past times are skipped. */
export function sessionJobs(
  session: Pick<SessionRecord, "id" | "endAt">,
  policy: EnforcementPolicy,
  now: number,
): ScheduledJob[] {
  const jobs: ScheduledJob[] = [
    ...reminderTimes(policy, session.endAt).map((at) => ({
      sessionId: session.id,
      kind: "REMINDER" as const,
      at,
      endAt: session.endAt,
    })),
    {
      sessionId: session.id,
      kind: "EXPIRING_TICK",
      at: session.endAt - policy.expiringThresholdMinutes * MINUTE_MS + TICK_DELAY_MS,
      endAt: session.endAt,
    },
    {
      sessionId: session.id,
      kind: "EXPIRE_TICK",
      at: session.endAt + TICK_DELAY_MS,
      endAt: session.endAt,
    },
  ];
  return jobs.filter((j) => j.at > now);
}

/**
 * Handles a verified provider callback. Idempotent on orderId: a replay never creates a second session, and
 * scheduling is retried on replay in case an earlier attempt failed after the session was written.
 */
export async function confirmPayment(
  p: ConfirmPorts,
  cb: ProviderCallback,
): Promise<
  Result<{
    outcome: "STARTED" | "EXTENDED" | "ALREADY_CONFIRMED" | "FAILED" | "REVIEW";
    sessionId?: string;
  }>
> {
  const payment = await p.payments.get(cb.orderId);
  if (!payment) return fail("NOT_FOUND", "ORDER_NOT_FOUND", "no such order");

  if (cb.outcome === "FAILED") {
    if (payment.status === "PENDING") await p.payments.markFailed(cb.orderId, cb.providerRef);
    return { ok: true, outcome: "FAILED" };
  }
  if (payment.status === "REVIEW") return { ok: true, outcome: "REVIEW" };

  if (payment.status !== "CONFIRMED" && cb.amountCents !== payment.amountCents) {
    // Never start a session for a different amount than we quoted; hold it for reconciliation.
    const held = await p.payments.markReview(
      cb.orderId,
      cb.providerRef,
      `AMOUNT_MISMATCH: quoted ${payment.amountCents}, provider ${cb.amountCents}`,
    );
    if (!held) {
      // A concurrent callback moved the payment on; report what actually happened.
      const current = await p.payments.get(cb.orderId);
      if (current?.status === "CONFIRMED") {
        return { ok: true, outcome: "ALREADY_CONFIRMED", sessionId: current.sessionId };
      }
    }
    return { ok: true, outcome: "REVIEW" };
  }

  const now = p.now();
  const policies = await p.catalog.getPolicyVersions(payment.operatorId);
  const policy = resolveVersion(policies, now);
  if (!policy) {
    // Money has arrived but we cannot start the session: fail loudly so the provider retries and ops is alerted.
    return fail(
      "FAILED_PRECONDITION",
      "NO_POLICY",
      "no enforcement policy in force for this operator",
    );
  }

  if (payment.kind === "EXTEND") return confirmExtension(p, payment, cb, policies, policy, now);

  const startAt = now;
  const endAt = startAt + payment.durationMinutes * MINUTE_MS;
  const started = transitionSession(
    undefined,
    { type: "PAYMENT_CONFIRMED", startAt, endAt },
    { policy },
  );
  if (!started.ok) return fail("FAILED_PRECONDITION", started.error.reason, started.error.message);

  const session = await newSession(p, payment, started.state, policy, now);
  const outcome: ConfirmOutcome = await p.payments.confirmAndStart(
    cb.orderId,
    { providerRef: cb.providerRef, feesCents: cb.feesCents, confirmedAt: now },
    session,
    (await identityGateApplies(p, payment.ownerUserId)) ? { uid: payment.ownerUserId } : undefined,
  );
  if (outcome.kind === "IDENTITY_REQUIRED") return { ok: true, outcome: "REVIEW" };
  if (outcome.kind === "NOT_FOUND") return fail("NOT_FOUND", "ORDER_NOT_FOUND", "no such order");
  if (outcome.kind === "BAD_STATE") {
    return fail("FAILED_PRECONDITION", "BAD_PAYMENT_STATE", `payment is ${outcome.status}`);
  }
  if (outcome.kind === "NOT_EXTENDABLE" || outcome.kind === "EXTENDED") {
    return fail(
      "FAILED_PRECONDITION",
      "BAD_PAYMENT_STATE",
      "unexpected outcome for a start payment",
    );
  }
  // Use the stored session's own times, which for a replay are the original ones.
  // A replay may arrive after a newer policy took effect: schedule with the version the session stored.
  const applied = policies.find((x) => x.version === outcome.session.policyVersion) ?? policy;
  await p.scheduler.schedule(sessionJobs(outcome.session, applied, now));
  return { ok: true, outcome: outcome.kind, sessionId: outcome.session.id };
}

/** The gate is on and this driver is not verified: a second started session must be held for review. */
async function identityGateApplies(p: ConfirmPorts, uid: string): Promise<boolean> {
  if (!p.identity) return false;
  const settings = await p.identity.getSettings();
  if (!settings.requireIdentityForSecondSession) return false;
  return (await p.identity.getIdentityStatus(uid)) !== "VERIFIED";
}

async function newSession(
  p: ConfirmPorts,
  payment: PaymentRecord,
  state: {
    status: SessionRecord["status"];
    startAt: number;
    endAt: number;
    delayedBooking: SessionRecord["delayedBooking"];
  },
  policy: EnforcementPolicy,
  now: number,
): Promise<SessionRecord> {
  return {
    ...state,
    id: payment.orderId,
    operatorId: payment.operatorId,
    zoneId: payment.zoneId,
    plate: payment.plate,
    plateDisplay: payment.plateDisplay,
    vehicleClass: payment.vehicleClass,
    amountCents: payment.amountCents,
    paymentIds: [payment.orderId],
    ownerUserId: await p.catalog.getVehicleOwner(payment.plate),
    payerUid: payment.ownerUserId,
    policyVersion: policy.version,
    rateTableId: payment.rateTableId,
    rateTableVersion: payment.rateTableVersion,
    createdAt: now,
  };
}

/** An EXTEND payment moves the end of the session it was made for; the session id and start never change. */
async function confirmExtension(
  p: ConfirmPorts,
  payment: PaymentRecord,
  cb: ProviderCallback,
  policies: EnforcementPolicy[],
  fallback: EnforcementPolicy,
  now: number,
): ReturnType<typeof confirmPayment> {
  const outcome = await p.payments.confirmAndExtend(
    cb.orderId,
    { providerRef: cb.providerRef, feesCents: cb.feesCents, confirmedAt: now },
    (session) => {
      // The session keeps the rules it started under.
      const applied = policies.find((x) => x.version === session.policyVersion) ?? fallback;
      if (session.endAt <= now) return { reject: "SESSION_ENDED" };
      // Priced from an end the session has since moved past (another extension landed first): the tariff
      // for these minutes may differ, so do not apply it; hold the payment for a manual refund.
      if (session.endAt !== payment.quotedStartAt) return { reject: "STALE_QUOTE" };
      const r = transitionSession(
        session,
        { type: "EXTENDED", newEndAt: session.endAt + payment.durationMinutes * MINUTE_MS },
        { policy: applied },
      );
      if (!r.ok) return { reject: r.error.reason };
      return {
        ...session,
        ...r.state,
        amountCents: session.amountCents + payment.amountCents,
        paymentIds: [...session.paymentIds, payment.orderId],
      };
    },
  );
  if (outcome.kind === "NOT_FOUND") return fail("NOT_FOUND", "ORDER_NOT_FOUND", "no such order");
  if (outcome.kind === "BAD_STATE") {
    return fail("FAILED_PRECONDITION", "BAD_PAYMENT_STATE", `payment is ${outcome.status}`);
  }
  if (outcome.kind === "NOT_EXTENDABLE") {
    // Money has arrived for a session that can no longer take it: hold for reconciliation (refund by hand).
    const held = await p.payments.markReview(
      cb.orderId,
      cb.providerRef,
      `SESSION_NOT_EXTENDABLE: ${outcome.reason}`,
    );
    if (!held) {
      const current = await p.payments.get(cb.orderId);
      if (current?.status === "CONFIRMED") {
        return { ok: true, outcome: "ALREADY_CONFIRMED", sessionId: current.targetSessionId };
      }
    }
    return { ok: true, outcome: "REVIEW" };
  }
  if (outcome.kind === "IDENTITY_REQUIRED") {
    return fail("FAILED_PRECONDITION", "BAD_PAYMENT_STATE", "unexpected outcome for an extension");
  }
  const applied = policies.find((x) => x.version === outcome.session.policyVersion) ?? fallback;
  await p.scheduler.schedule(sessionJobs(outcome.session, applied, now));
  return { ok: true, outcome: outcome.kind, sessionId: outcome.session.id };
}
