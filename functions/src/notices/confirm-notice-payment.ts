import { transitionNotice } from "../domain/notice-state";
import { resolveVersion } from "../domain/versioning";
import { withState } from "./apply-state";
import { fail, type Result } from "../payments/result";
import type { ProviderCallback } from "../payments/types";
import type { NoticePorts } from "./types";

type Ports = Pick<NoticePorts, "now" | "catalog" | "notices" | "payments">;

/**
 * Handles a verified provider callback for a notice payment. Idempotent on orderId: a replay never pays twice.
 * The notice is judged as it stood when the driver was quoted (the same "price fixed at checkout" rule as for
 * sessions), so a payment started just before the escalation date is honoured at the lower amount. Money that
 * arrives for a notice that can no longer take it (disputed meanwhile, waived, already paid) or at an amount
 * that does not match is held in REVIEW for a manual refund; it is never dropped.
 */
export async function confirmNoticePayment(
  p: Ports,
  cb: ProviderCallback,
): Promise<
  Result<{ outcome: "PAID" | "ALREADY_CONFIRMED" | "FAILED" | "REVIEW"; noticeId?: string }>
> {
  const payment = await p.payments.get(cb.orderId);
  if (!payment) return fail("NOT_FOUND", "ORDER_NOT_FOUND", "no such order");

  if (cb.outcome === "FAILED") {
    if (payment.status === "PENDING") await p.payments.markFailed(cb.orderId, cb.providerRef);
    return { ok: true, outcome: "FAILED" };
  }
  if (payment.status === "REVIEW") return { ok: true, outcome: "REVIEW" };
  if (payment.status === "CONFIRMED") {
    return { ok: true, outcome: "ALREADY_CONFIRMED", noticeId: payment.noticeId };
  }

  if (cb.amountCents !== payment.amountCents) {
    const held = await p.payments.markReview(
      cb.orderId,
      cb.providerRef,
      `AMOUNT_MISMATCH: quoted ${payment.amountCents}, provider ${cb.amountCents}`,
    );
    if (!held) return alreadyConfirmedOrReview(p, cb.orderId);
    return { ok: true, outcome: "REVIEW" };
  }

  const now = p.now();
  const policies = await p.catalog.getPolicyVersions(payment.operatorId);
  const outcome = await p.payments.confirmAndPay(
    cb.orderId,
    { providerRef: cb.providerRef, feesCents: cb.feesCents, confirmedAt: now },
    (notice, pay) => {
      const policy =
        policies.find((x) => x.version === notice.policyVersion) ?? resolveVersion(policies, now);
      if (!policy) return { reject: "NO_POLICY" };
      // Judge the notice as it was when the driver was quoted. A notice that is DISPUTED, WAIVED, PAID... now has
      // no PENALTY_PAID transition and is refused here.
      const r = transitionNotice(notice, { type: "PENALTY_PAID", now: pay.createdAt }, { policy });
      if (!r.ok) return { reject: r.error.reason };
      if (r.state.amountCents !== pay.amountCents) {
        return { reject: `AMOUNT_CHANGED: owed ${r.state.amountCents}, paid ${pay.amountCents}` };
      }
      return {
        notice: {
          ...withState(notice, r.state),
          paymentId: pay.orderId,
          paidAt: now,
          timeline: [...notice.timeline, { at: now, event: "PAID", by: pay.ownerUserId }],
        },
        audit: {
          operatorId: notice.operatorId,
          actorUid: pay.ownerUserId,
          action: "notice.paid",
          details: { noticeId: notice.id, orderId: pay.orderId, amountCents: pay.amountCents },
          at: now,
        },
      };
    },
  );

  switch (outcome.kind) {
    case "NOT_FOUND":
      return fail("NOT_FOUND", "ORDER_NOT_FOUND", "no such order");
    case "BAD_STATE":
      return fail("FAILED_PRECONDITION", "BAD_PAYMENT_STATE", `payment is ${outcome.status}`);
    case "NOT_PAYABLE": {
      if (outcome.reason === "NO_POLICY") {
        // Money has arrived but we cannot judge the notice: fail loudly so the provider retries.
        return fail(
          "FAILED_PRECONDITION",
          "NO_POLICY",
          "no enforcement policy in force for this operator",
        );
      }
      const held = await p.payments.markReview(
        cb.orderId,
        cb.providerRef,
        `NOTICE_NOT_PAYABLE: ${outcome.reason}`,
      );
      if (!held) return alreadyConfirmedOrReview(p, cb.orderId);
      return { ok: true, outcome: "REVIEW" };
    }
    case "ALREADY_CONFIRMED":
    case "PAID":
      return { ok: true, outcome: outcome.kind, noticeId: payment.noticeId };
  }
}

async function alreadyConfirmedOrReview(
  p: Ports,
  orderId: string,
): Promise<{ ok: true; outcome: "ALREADY_CONFIRMED" | "REVIEW"; noticeId?: string }> {
  const current = await p.payments.get(orderId);
  return current?.status === "CONFIRMED"
    ? { ok: true, outcome: "ALREADY_CONFIRMED", noticeId: current.noticeId }
    : { ok: true, outcome: "REVIEW" };
}
