import { hasModule } from "../domain/entitlements";
import { transitionNotice } from "../domain/notice-state";
import { resolveVersion } from "../domain/versioning";
import { ORDER_ID } from "../payments/checkout";
import { fail, type Result } from "../payments/result";
import type { ProviderCheckout } from "../payments/types";
import type { NoticePaymentRecord, NoticePorts } from "./types";

export interface PayNoticeInput {
  /** Client-generated idempotency key (UUID): a retried request with the same id returns the same order. */
  orderId: string;
  noticeId: string;
}

export interface PayNoticeResult {
  payment: NoticePaymentRecord;
  checkout: ProviderCheckout;
}

/**
 * "Pay a notice": the server works out what is owed from the notice, its policy version and its own clock (the
 * escalated amount once the escalation date has passed), records a PENDING payment keyed by orderId and asks the
 * provider for a checkout. The notice only becomes PAID when the payment is confirmed. Any signed-in driver may pay.
 */
export async function createNoticeCheckout(
  p: NoticePorts,
  caller: { uid: string },
  input: PayNoticeInput,
): Promise<Result<PayNoticeResult>> {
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
  if (typeof input.noticeId !== "string" || input.noticeId === "" || input.noticeId.includes("/")) {
    return fail("INVALID_ARGUMENT", "INVALID_NOTICE_ID", "noticeId is required");
  }

  const existing = await p.payments.get(input.orderId);
  if (existing) {
    if (existing.ownerUserId !== caller.uid || existing.noticeId !== input.noticeId) {
      return fail("ALREADY_EXISTS", "ORDER_ID_IN_USE", "this orderId belongs to another request");
    }
    if (existing.status === "PENDING" && !existing.providerRef && !existing.checkoutUrl) {
      return startCheckout(p, existing);
    }
    return {
      ok: true,
      payment: existing,
      checkout: { providerRef: existing.providerRef, url: existing.checkoutUrl },
    };
  }

  const notice = await p.notices.get(input.noticeId);
  if (!notice) return fail("NOT_FOUND", "NOTICE_NOT_FOUND", "no such notice");
  const entitlements = await p.catalog.getEntitlements(notice.operatorId);
  if (!entitlements || !hasModule(entitlements, "core")) {
    return fail(
      "FAILED_PRECONDITION",
      "OPERATOR_NOT_AVAILABLE",
      "this operator is not accepting payments",
    );
  }

  const now = p.now();
  const policies = await p.catalog.getPolicyVersions(notice.operatorId);
  const policy =
    policies.find((x) => x.version === notice.policyVersion) ?? resolveVersion(policies, now);
  if (!policy) return fail("FAILED_PRECONDITION", "NO_POLICY", "no enforcement policy in force");

  // The status the driver would see now: escalation and referral are applied from the clock.
  const current = transitionNotice(notice, { type: "TICK", now }, { policy });
  if (!current.ok) return fail("FAILED_PRECONDITION", current.error.reason, current.error.message);
  const owed = current.state;
  if (owed.status !== "ISSUED" && owed.status !== "ESCALATED") {
    const reasons: Record<string, [string, string]> = {
      DISPUTED: [
        "NOTICE_DISPUTED",
        "this notice is being disputed; it can be paid once the dispute is decided",
      ],
      REFERRED: [
        "NOTICE_REFERRED",
        "this notice has been referred for collection and cannot be paid here",
      ],
      PAID: ["NOTICE_ALREADY_PAID", "this notice is already paid"],
    };
    const [reason, message] = reasons[owed.status] ?? [
      "NOTICE_NOT_PAYABLE",
      `this notice is ${owed.status}`,
    ];
    return fail("FAILED_PRECONDITION", reason, message);
  }
  if (owed.amountCents <= 0) {
    return fail("FAILED_PRECONDITION", "NOTHING_TO_PAY", "nothing is owed on this notice");
  }

  const payment: NoticePaymentRecord = {
    orderId: input.orderId,
    operatorId: notice.operatorId,
    provider: p.provider.name,
    status: "PENDING",
    amountCents: owed.amountCents,
    ownerUserId: caller.uid,
    noticeId: notice.id,
    noticeNo: notice.noticeNo,
    plate: notice.plate,
    quotedStatus: owed.status,
    createdAt: now,
  };
  if (!(await p.payments.createPending(payment))) {
    return fail("ALREADY_EXISTS", "ORDER_ID_IN_USE", "this orderId was just used");
  }
  return startCheckout(p, payment);
}

async function startCheckout(
  p: NoticePorts,
  order: NoticePaymentRecord,
): Promise<{ ok: true; payment: NoticePaymentRecord; checkout: ProviderCheckout }> {
  const checkout = await p.provider.createCheckout({
    orderId: order.orderId,
    amountCents: order.amountCents,
  });
  const payment = { ...order };
  if (checkout.providerRef !== undefined || checkout.url !== undefined) {
    await p.payments.setCheckout(order.orderId, checkout);
    if (checkout.providerRef !== undefined) payment.providerRef = checkout.providerRef;
    if (checkout.url !== undefined) payment.checkoutUrl = checkout.url;
  }
  return { ok: true, payment, checkout };
}
