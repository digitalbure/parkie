import { hasModule } from "../domain/entitlements";
import { transitionNotice } from "../domain/notice-state";
import { endOfWorkingDay } from "../domain/time";
import { resolveVersion } from "../domain/versioning";
import type { Caller } from "../enforcement/types";
import { withState } from "./apply-state";
import { fail, type Failure, type Result } from "../payments/result";
import type { DisputeRecord, NoticePorts } from "./types";

export const MAX_ATTACHMENTS = 5;
export const MIN_REASON = 10;
export const MAX_REASON = 2000;
/** §18.2: a supervisor decides within ten working days. */
export const DECISION_WORKING_DAYS = 10;
export const DECIDING_ROLES = ["supervisor", "admin"] as const;

export interface FileDisputeInput {
  noticeId: string;
  reason: string;
  /** Storage paths under `disputes/<operatorId>/<noticeId>/`; each must be an uploaded object. */
  attachments?: string[];
}

const badNoticeId = (id: unknown): Failure | undefined =>
  typeof id !== "string" || id === "" || id.includes("/")
    ? fail("INVALID_ARGUMENT", "INVALID_NOTICE_ID", "noticeId is required")
    : undefined;

/**
 * "Dispute": the registered owner of the plate disputes a notice within the dispute window (§18.2). It moves the
 * notice to DISPUTED, which stops the payment clock, and opens the dispute for a supervisor. A notice has at most
 * one dispute (the id is the notice's id), so a rejected dispute leads to payment, not another dispute.
 */
export async function fileDispute(
  p: NoticePorts,
  caller: { uid: string },
  input: FileDisputeInput,
): Promise<Result<{ dispute: DisputeRecord; created: boolean }>> {
  if (typeof caller.uid !== "string" || caller.uid === "") {
    return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  }
  const bad = badNoticeId(input.noticeId);
  if (bad) return bad;
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < MIN_REASON || reason.length > MAX_REASON) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_REASON",
      `the reason must be ${MIN_REASON}-${MAX_REASON} characters`,
    );
  }
  const attachments = input.attachments ?? [];

  const notice = await p.notices.get(input.noticeId);
  // Only the registered owner can see that a notice exists: anyone else gets the same answer as for a missing one.
  if (!notice || notice.ownerUserId === null || notice.ownerUserId !== caller.uid) {
    if (notice && notice.ownerUserId === null) {
      return fail(
        "PERMISSION_DENIED",
        "NO_REGISTERED_OWNER",
        "this plate has no registered owner; dispute through an agent or the support line",
      );
    }
    return fail("NOT_FOUND", "NOTICE_NOT_FOUND", "no such notice");
  }

  const prefix = `disputes/${notice.operatorId}/${notice.id}/`;
  const okPath = (x: unknown) =>
    typeof x === "string" &&
    x.startsWith(prefix) &&
    x.length > prefix.length &&
    /^[A-Za-z0-9_./-]+$/.test(x) &&
    !x.includes("..");
  if (
    !Array.isArray(attachments) ||
    attachments.length > MAX_ATTACHMENTS ||
    new Set(attachments).size !== attachments.length ||
    !attachments.every(okPath)
  ) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_ATTACHMENTS",
      `attachments must be up to ${MAX_ATTACHMENTS} distinct storage paths under ${prefix}`,
    );
  }

  // A retry of a filed dispute returns it as it was.
  const stored = await p.disputes.get(notice.id);
  if (stored) return { ok: true, dispute: stored, created: false };

  const entitlements = await p.catalog.getEntitlements(notice.operatorId);
  if (!entitlements || !hasModule(entitlements, "core")) {
    return fail(
      "FAILED_PRECONDITION",
      "OPERATOR_NOT_AVAILABLE",
      "this operator cannot take disputes",
    );
  }
  if (attachments.length > 0) {
    const missing = await p.evidence.missing(attachments);
    if (missing.length > 0) {
      return fail(
        "FAILED_PRECONDITION",
        "ATTACHMENT_NOT_UPLOADED",
        `${missing.length} attachment(s) have not been uploaded`,
      );
    }
  }

  const now = p.now();
  const policies = await p.catalog.getPolicyVersions(notice.operatorId);
  const r = await p.disputes.file(notice.id, (n, existing) => {
    if (existing) return { ok: true, existing };
    const policy =
      policies.find((x) => x.version === n.policyVersion) ?? resolveVersion(policies, now);
    if (!policy) return fail("FAILED_PRECONDITION", "NO_POLICY", "no enforcement policy in force");
    const t = transitionNotice(n, { type: "DISPUTE_FILED", now }, { policy });
    if (!t.ok) {
      const code = t.error.code === "WINDOW_CLOSED" ? "DISPUTE_WINDOW_CLOSED" : t.error.reason;
      return fail("FAILED_PRECONDITION", code, t.error.message);
    }
    const dispute: DisputeRecord = {
      id: n.id,
      operatorId: n.operatorId,
      noticeId: n.id,
      noticeNo: n.noticeNo,
      plate: n.plate,
      ownerUserId: caller.uid,
      reason,
      attachments: [...attachments],
      status: "OPEN",
      filedAt: now,
      decisionDueAt: endOfWorkingDay(now, DECISION_WORKING_DAYS),
    };
    return {
      ok: true as const,
      notice: {
        ...withState(n, t.state),
        timeline: [...n.timeline, { at: now, event: "DISPUTED", by: caller.uid }],
      },
      dispute,
      audit: {
        operatorId: n.operatorId,
        actorUid: caller.uid,
        action: "dispute.filed",
        details: { noticeId: n.id, attachments: attachments.length },
        at: now,
      },
    };
  });
  if (!r.ok) return r;
  return { ok: true, dispute: r.dispute, created: r.created };
}

export interface DecideDisputeInput {
  noticeId: string;
  decision: "UPHELD" | "REJECTED";
  /** Required: the written reason the driver is told (§18.2). */
  reason: string;
}

/**
 * A supervisor (or admin) of the notice's operator decides a dispute with a written reason. UPHELD cancels the
 * notice; REJECTED returns it to ISSUED with the payment clock pushed back by the time it was open (§10.2).
 */
export async function decideDispute(
  p: NoticePorts,
  caller: Caller,
  input: DecideDisputeInput,
): Promise<Result<{ dispute: DisputeRecord }>> {
  if (typeof caller.uid !== "string" || caller.uid === "") {
    return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  }
  if (
    typeof caller.operatorId !== "string" ||
    caller.operatorId === "" ||
    !(DECIDING_ROLES as readonly string[]).includes(String(caller.role))
  ) {
    return fail(
      "PERMISSION_DENIED",
      "NOT_A_DECIDER",
      "only supervisors and admins decide disputes",
    );
  }
  const bad = badNoticeId(input.noticeId);
  if (bad) return bad;
  if (input.decision !== "UPHELD" && input.decision !== "REJECTED") {
    return fail("INVALID_ARGUMENT", "INVALID_DECISION", "decision must be UPHELD or REJECTED");
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < MIN_REASON || reason.length > MAX_REASON) {
    return fail(
      "INVALID_ARGUMENT",
      "INVALID_REASON",
      `a decision needs a reason of ${MIN_REASON}-${MAX_REASON} characters`,
    );
  }

  const operatorId = caller.operatorId;
  const now = p.now();
  const policies = await p.catalog.getPolicyVersions(operatorId);
  const r = await p.disputes.decide(input.noticeId, (n, dispute) => {
    // Another operator's notice looks the same as a missing one.
    if (n.operatorId !== operatorId || !dispute) {
      return fail("NOT_FOUND", "DISPUTE_NOT_FOUND", "no such dispute");
    }
    if (dispute.status !== "OPEN") {
      return fail(
        "FAILED_PRECONDITION",
        "DISPUTE_ALREADY_DECIDED",
        "this dispute has been decided",
      );
    }
    const policy =
      policies.find((x) => x.version === n.policyVersion) ?? resolveVersion(policies, now);
    if (!policy) return fail("FAILED_PRECONDITION", "NO_POLICY", "no enforcement policy in force");
    const t = transitionNotice(
      n,
      input.decision === "UPHELD"
        ? { type: "DISPUTE_UPHELD", now, reason }
        : { type: "DISPUTE_REJECTED", now, reason },
      { policy },
    );
    if (!t.ok) return fail("FAILED_PRECONDITION", t.error.reason, t.error.message);
    return {
      ok: true as const,
      notice: {
        ...withState(n, t.state),
        timeline: [...n.timeline, { at: now, event: `DISPUTE_${input.decision}`, by: caller.uid }],
      },
      dispute: {
        ...dispute,
        status: input.decision,
        decision: { by: caller.uid, reason, at: now },
      },
      audit: {
        operatorId,
        actorUid: caller.uid,
        action: input.decision === "UPHELD" ? "dispute.upheld" : "dispute.rejected",
        details: { noticeId: n.id },
        at: now,
      },
    };
  });
  if (!r.ok) return r;
  return { ok: true, dispute: r.dispute };
}
