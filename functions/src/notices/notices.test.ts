import { beforeEach, describe, expect, it } from "vitest";
import { endOfWorkingDay } from "../domain/time";
import type { ProviderCallback } from "../payments/types";
import { confirmNoticePayment } from "./confirm-notice-payment";
import { decideDispute, fileDispute, type FileDisputeInput } from "./dispute";
import { createNoticeCheckout } from "./pay-notice";
import {
  DAY,
  MIN,
  T0,
  makeWorld,
  notice,
  owner,
  policy,
  supervisor,
  type World,
} from "./test-support";

let world: World;
beforeEach(() => {
  world = makeWorld(); // now = T0 + 1 day, one ISSUED notice of FJ$20
});

const NOTICE_ID = "opA-draft-0001";
const pay = (over: { orderId?: string; noticeId?: string } = {}, who = owner) =>
  createNoticeCheckout(world.ports, who, { orderId: "order-0001", noticeId: NOTICE_ID, ...over });
const callback = (over: Partial<ProviderCallback> = {}): ProviderCallback => ({
  orderId: "order-0001",
  providerRef: "prov-1",
  outcome: "SUCCESS",
  amountCents: 2000,
  ...over,
});
const confirm = (over: Partial<ProviderCallback> = {}) =>
  confirmNoticePayment(world.ports, callback(over));

describe("createNoticeCheckout", () => {
  it("quotes the penalty from the notice, with no amount from the client", async () => {
    const r = await pay();
    expect(r).toMatchObject({
      ok: true,
      payment: {
        orderId: "order-0001",
        amountCents: 2000,
        status: "PENDING",
        ownerUserId: "owner1",
        noticeId: NOTICE_ID,
        noticeNo: "OPA-2026-000001",
        quotedStatus: "ISSUED",
        createdAt: world.w.time,
      },
    });
    expect(world.w.checkouts).toBe(1);
  });

  it("any signed-in driver can pay, not only the owner", async () => {
    expect(await pay({}, { uid: "someone-else" })).toMatchObject({
      ok: true,
      payment: { ownerUserId: "someone-else", amountCents: 2000 },
    });
  });

  it("quotes the escalated amount once the escalation date has passed", async () => {
    world.w.time = T0 + 29 * DAY;
    expect(await pay()).toMatchObject({
      ok: true,
      payment: { amountCents: 3000, quotedStatus: "ESCALATED" },
    });
  });

  it("a retry with the same orderId returns the same order and asks the provider once", async () => {
    await pay();
    const again = await pay();
    expect(again).toMatchObject({
      ok: true,
      payment: { orderId: "order-0001", amountCents: 2000 },
    });
    expect(world.w.checkouts).toBe(1);
    expect(world.w.payments.size).toBe(1);
  });

  it("asks the provider again when a crash left an order with no checkout", async () => {
    await pay();
    const p = world.w.payments.get("order-0001")!;
    world.w.payments.set("order-0001", { ...p, providerRef: undefined });
    await pay();
    expect(world.w.checkouts).toBe(2);
  });

  it.each([
    ["another driver's orderId", () => pay({}, { uid: "other" })],
    ["the same orderId for another notice", () => pay({ noticeId: "opA-draft-0002" })],
  ])("refuses %s", async (_n, again) => {
    world.w.notices.set("opA-draft-0002", notice({ id: "opA-draft-0002" }));
    await pay();
    expect(await again()).toMatchObject({ ok: false, error: { reason: "ORDER_ID_IN_USE" } });
  });

  it("refuses an orderId a session payment already uses", async () => {
    world.w.sessionOrderIds.add("order-0001");
    expect(await pay()).toMatchObject({ ok: false, error: { reason: "ORDER_ID_IN_USE" } });
  });

  it.each([
    ["no sign-in", () => pay({}, { uid: "" }), "SIGN_IN_REQUIRED"],
    ["a short orderId", () => pay({ orderId: "x" }), "INVALID_ORDER_ID"],
    ["a path as notice id", () => pay({ noticeId: "a/b" }), "INVALID_NOTICE_ID"],
    ["an unknown notice", () => pay({ noticeId: "nope" }), "NOTICE_NOT_FOUND"],
  ])("refuses %s", async (_n, run, reason) => {
    expect(await run()).toMatchObject({ ok: false, error: { reason } });
    expect(world.w.payments.size).toBe(0);
  });

  it("needs the operator's core module", async () => {
    world.w.entitlements = undefined;
    expect(await pay()).toMatchObject({ ok: false, error: { reason: "OPERATOR_NOT_AVAILABLE" } });
  });

  it.each([
    ["disputed", () => notice({ status: "DISPUTED", disputedAt: T0 + DAY }), "NOTICE_DISPUTED"],
    ["paid", () => notice({ status: "PAID" }), "NOTICE_ALREADY_PAID"],
    ["waived", () => notice({ status: "WAIVED" }), "NOTICE_NOT_PAYABLE"],
    ["cancelled", () => notice({ status: "CANCELLED" }), "NOTICE_NOT_PAYABLE"],
  ])("refuses a notice that is %s", async (_n, make, reason) => {
    world.w.notices.set(NOTICE_ID, make());
    expect(await pay()).toMatchObject({ ok: false, error: { reason } });
  });

  it("refuses a notice referred for collection (56 days on, by the clock)", async () => {
    world.w.time = T0 + 57 * DAY;
    expect(await pay()).toMatchObject({ ok: false, error: { reason: "NOTICE_REFERRED" } });
  });

  it("judges the notice under the policy version it stored", async () => {
    world.w.policies = [policy(), { ...policy(), version: 2, effectiveFrom: T0 }];
    expect(await pay()).toMatchObject({ ok: true, payment: { amountCents: 2000 } });
  });
});

describe("confirmNoticePayment", () => {
  beforeEach(async () => {
    await pay();
  });

  it("marks the notice PAID, records who paid and when, and audits it", async () => {
    expect(await confirm()).toMatchObject({ ok: true, outcome: "PAID", noticeId: NOTICE_ID });
    expect(world.w.notices.get(NOTICE_ID)).toMatchObject({
      status: "PAID",
      amountCents: 2000,
      paymentId: "order-0001",
      paidAt: world.w.time,
    });
    expect(world.w.notices.get(NOTICE_ID)!.timeline.at(-1)).toMatchObject({
      event: "PAID",
      by: "owner1",
    });
    expect(world.w.payments.get("order-0001")).toMatchObject({
      status: "CONFIRMED",
      providerRef: "prov-1",
    });
    expect(world.w.audit).toEqual([
      expect.objectContaining({
        action: "notice.paid",
        actorUid: "owner1",
        details: { noticeId: NOTICE_ID, orderId: "order-0001", amountCents: 2000 },
      }),
    ]);
  });

  it("is idempotent: a replayed callback pays once and audits once", async () => {
    await confirm();
    expect(await confirm()).toMatchObject({ ok: true, outcome: "ALREADY_CONFIRMED" });
    expect(await confirm({ providerRef: "prov-2" })).toMatchObject({
      outcome: "ALREADY_CONFIRMED",
    });
    expect(world.w.audit).toHaveLength(1);
    expect(world.w.payments.get("order-0001")!.providerRef).toBe("prov-1");
  });

  it("holds a payment of the wrong amount for review and leaves the notice alone", async () => {
    expect(await confirm({ amountCents: 1500 })).toMatchObject({ ok: true, outcome: "REVIEW" });
    expect(world.w.payments.get("order-0001")).toMatchObject({
      status: "REVIEW",
      reviewReason: "AMOUNT_MISMATCH: quoted 2000, provider 1500",
    });
    expect(world.w.notices.get(NOTICE_ID)!.status).toBe("ISSUED");
    expect(await confirm()).toMatchObject({ outcome: "REVIEW" }); // a later callback does not release it
    expect(world.w.notices.get(NOTICE_ID)!.status).toBe("ISSUED");
  });

  it("records a failed payment, and a late success still pays", async () => {
    expect(await confirm({ outcome: "FAILED", amountCents: 0 })).toMatchObject({
      outcome: "FAILED",
    });
    expect(world.w.payments.get("order-0001")!.status).toBe("FAILED");
    expect(await confirm()).toMatchObject({ outcome: "PAID" });
  });

  it("an unknown order is NOT_FOUND", async () => {
    expect(await confirm({ orderId: "order-9999" })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", reason: "ORDER_NOT_FOUND" },
    });
  });

  it("honours the price fixed at checkout: quoted before escalation, paid after, is still FJ$20", async () => {
    world.w.time = T0 + 28 * DAY - 5 * MIN; // quote 5 min before the escalation date
    await pay({ orderId: "order-0002" });
    world.w.time = T0 + 28 * DAY + 5 * MIN; // the callback lands 10 minutes later, after escalation
    expect(await confirm({ orderId: "order-0002" })).toMatchObject({ outcome: "PAID" });
    expect(world.w.notices.get(NOTICE_ID)).toMatchObject({ status: "PAID", amountCents: 2000 });
  });

  it("a quote taken after escalation is paid at the escalated amount", async () => {
    world.w.time = T0 + 30 * DAY;
    await pay({ orderId: "order-0002" });
    expect(await confirm({ orderId: "order-0002", amountCents: 3000 })).toMatchObject({
      outcome: "PAID",
    });
    expect(world.w.notices.get(NOTICE_ID)).toMatchObject({ status: "PAID", amountCents: 3000 });
  });

  it.each([
    ["disputed after the quote", () => notice({ status: "DISPUTED", disputedAt: world.w.time })],
    ["waived after the quote", () => notice({ status: "WAIVED" })],
    ["paid by another payment", () => notice({ status: "PAID" })],
    ["cancelled after the quote", () => notice({ status: "CANCELLED" })],
  ])("holds the money for review when the notice was %s", async (_n, make) => {
    world.w.notices.set(NOTICE_ID, make());
    expect(await confirm()).toMatchObject({ ok: true, outcome: "REVIEW" });
    expect(world.w.payments.get("order-0001")!.reviewReason).toMatch(/^NOTICE_NOT_PAYABLE: /);
    expect(world.w.audit).toHaveLength(0);
  });

  it("two drivers paying the same notice: the first pays it, the second is held for a refund", async () => {
    await pay({ orderId: "order-0002" }, { uid: "friend" });
    expect(await confirm()).toMatchObject({ outcome: "PAID" });
    expect(await confirm({ orderId: "order-0002", providerRef: "prov-2" })).toMatchObject({
      outcome: "REVIEW",
    });
    expect(world.w.payments.get("order-0002")!.status).toBe("REVIEW");
    expect(world.w.audit).toHaveLength(1);
  });

  it("holds when the amount owed changed since the quote (a dispute rejected in between moved the dates)", async () => {
    world.w.time = T0 + 30 * DAY; // escalated: quote 3000
    await pay({ orderId: "order-0002" });
    // A dispute that ran for 10 days has since pushed the escalation date out, so the notice is FJ$20 again.
    world.w.notices.set(NOTICE_ID, notice({ pausedMs: 10 * DAY }));
    expect(await confirm({ orderId: "order-0002", amountCents: 3000 })).toMatchObject({
      outcome: "REVIEW",
    });
    expect(world.w.payments.get("order-0002")!.reviewReason).toMatch(
      /^NOTICE_NOT_PAYABLE: AMOUNT_CHANGED/,
    );
  });

  it("fails loudly, for the provider to retry, when no policy is in force", async () => {
    world.w.policies = [];
    expect(await confirm()).toMatchObject({ ok: false, error: { reason: "NO_POLICY" } });
    expect(world.w.payments.get("order-0001")!.status).toBe("PENDING");
  });
});

describe("fileDispute", () => {
  const dispute = (over: Partial<FileDisputeInput> = {}, who = owner) =>
    fileDispute(world.ports, who, {
      noticeId: NOTICE_ID,
      reason: "I had a valid paid session, here is the receipt.",
      ...over,
    });

  it("opens a dispute, moves the notice to DISPUTED, and sets a decision due date", async () => {
    const r = await dispute();
    expect(r).toMatchObject({
      ok: true,
      created: true,
      dispute: {
        id: NOTICE_ID,
        noticeNo: "OPA-2026-000001",
        status: "OPEN",
        ownerUserId: "owner1",
        filedAt: world.w.time,
        decisionDueAt: endOfWorkingDay(world.w.time, 10),
        attachments: [],
      },
    });
    expect(world.w.notices.get(NOTICE_ID)).toMatchObject({
      status: "DISPUTED",
      disputedAt: world.w.time,
    });
    expect(world.w.notices.get(NOTICE_ID)!.timeline.at(-1)).toMatchObject({ event: "DISPUTED" });
    expect(world.w.audit).toEqual([
      expect.objectContaining({ action: "dispute.filed", actorUid: "owner1" }),
    ]);
  });

  it("a retry returns the stored dispute without filing twice", async () => {
    await dispute();
    world.w.time += DAY;
    expect(await dispute({ reason: "A different reason, but a retry." })).toMatchObject({
      ok: true,
      created: false,
      dispute: { reason: "I had a valid paid session, here is the receipt." },
    });
    expect(world.w.audit).toHaveLength(1);
  });

  it("only the registered owner can dispute; anyone else is told there is no such notice", async () => {
    expect(await dispute({}, { uid: "someone-else" })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", reason: "NOTICE_NOT_FOUND" },
    });
    expect(world.w.disputes.size).toBe(0);
    expect(world.w.notices.get(NOTICE_ID)!.status).toBe("ISSUED");
  });

  it("a notice with no registered owner points to the agent or support route", async () => {
    world.w.notices.set(NOTICE_ID, notice({ ownerUserId: null }));
    expect(await dispute()).toMatchObject({
      ok: false,
      error: { code: "PERMISSION_DENIED", reason: "NO_REGISTERED_OWNER" },
    });
  });

  it.each([
    ["no sign-in", { uid: "" }, {}, "SIGN_IN_REQUIRED"],
    ["a missing notice id", owner, { noticeId: "" }, "INVALID_NOTICE_ID"],
    ["a short reason", owner, { reason: "no" }, "INVALID_REASON"],
    ["a blank reason", owner, { reason: "           " }, "INVALID_REASON"],
    ["a huge reason", owner, { reason: "x".repeat(2001) }, "INVALID_REASON"],
    ["an unknown notice", owner, { noticeId: "nope" }, "NOTICE_NOT_FOUND"],
  ])("refuses %s", async (_n, who, over, reason) => {
    expect(await dispute(over, who)).toMatchObject({ ok: false, error: { reason } });
    expect(world.w.disputes.size).toBe(0);
  });

  it("closes after the dispute window (14 days from issue)", async () => {
    world.w.time = T0 + 15 * DAY;
    expect(await dispute()).toMatchObject({
      ok: false,
      error: { reason: "DISPUTE_WINDOW_CLOSED" },
    });
    world.w.time = T0 + 14 * DAY - MIN;
    expect(await dispute()).toMatchObject({ ok: true });
  });

  it.each([
    ["paid", () => notice({ status: "PAID" })],
    ["waived", () => notice({ status: "WAIVED" })],
    ["cancelled", () => notice({ status: "CANCELLED" })],
  ])("cannot dispute a notice that is %s", async (_n, make) => {
    world.w.notices.set(NOTICE_ID, make());
    expect(await dispute()).toMatchObject({ ok: false, error: { code: "FAILED_PRECONDITION" } });
    expect(world.w.disputes.size).toBe(0);
  });

  it("needs the operator's core module", async () => {
    world.w.entitlements = undefined;
    expect(await dispute()).toMatchObject({
      ok: false,
      error: { reason: "OPERATOR_NOT_AVAILABLE" },
    });
  });

  describe("attachments", () => {
    const dir = `disputes/opA/${NOTICE_ID}`;
    it("accepts uploaded files under the notice's own folder", async () => {
      world.w.uploaded = new Set([`${dir}/receipt.jpg`, `${dir}/ticket.pdf`]);
      expect(
        await dispute({ attachments: [`${dir}/receipt.jpg`, `${dir}/ticket.pdf`] }),
      ).toMatchObject({
        ok: true,
        dispute: { attachments: [`${dir}/receipt.jpg`, `${dir}/ticket.pdf`] },
      });
    });

    it("refuses files that are not uploaded, and files the dispute stores nothing for", async () => {
      world.w.uploaded = new Set();
      expect(await dispute({ attachments: [`${dir}/receipt.jpg`] })).toMatchObject({
        ok: false,
        error: { reason: "ATTACHMENT_NOT_UPLOADED" },
      });
      expect(world.w.disputes.size).toBe(0);
      expect(world.w.notices.get(NOTICE_ID)!.status).toBe("ISSUED");
    });

    it.each([
      ["another notice's folder", [`disputes/opA/opA-draft-0002/r.jpg`]],
      ["another operator's folder", [`disputes/opB/${NOTICE_ID}/r.jpg`]],
      ["the evidence folder", [`evidence/opA/${NOTICE_ID}/r.jpg`]],
      ["a traversal", [`${dir}/../opA-draft-0002/r.jpg`]],
      ["the bare folder", [`${dir}/`]],
      ["the same file twice", [`${dir}/r.jpg`, `${dir}/r.jpg`]],
      ["too many files", Array.from({ length: 6 }, (_, i) => `${dir}/${i}.jpg`)],
      ["a non-string", [42 as never]],
    ])("rejects %s", async (_n, attachments) => {
      expect(await dispute({ attachments })).toMatchObject({
        ok: false,
        error: { reason: "INVALID_ATTACHMENTS" },
      });
    });
  });
});

describe("decideDispute", () => {
  beforeEach(async () => {
    await fileDispute(world.ports, owner, {
      noticeId: NOTICE_ID,
      reason: "I had a valid paid session.",
    });
    world.w.audit.length = 0;
    world.w.time += 3 * DAY;
  });
  const decide = (
    over: { decision?: "UPHELD" | "REJECTED"; reason?: string; noticeId?: string } = {},
    who: Parameters<typeof decideDispute>[1] = supervisor,
  ) =>
    decideDispute(world.ports, who, {
      noticeId: NOTICE_ID,
      decision: "UPHELD",
      reason: "The driver's receipt shows a paid session.",
      ...over,
    });

  it("upholding cancels the notice and records who decided, when and why", async () => {
    const r = await decide();
    expect(r).toMatchObject({
      ok: true,
      dispute: {
        status: "UPHELD",
        decision: {
          by: "sup1",
          reason: "The driver's receipt shows a paid session.",
          at: world.w.time,
        },
      },
    });
    const n = world.w.notices.get(NOTICE_ID)!;
    expect(n.status).toBe("CANCELLED");
    expect(n.disputedAt).toBeUndefined();
    expect(n.timeline.at(-1)).toMatchObject({ event: "DISPUTE_UPHELD", by: "sup1" });
    expect(world.w.audit).toEqual([
      expect.objectContaining({ action: "dispute.upheld", actorUid: "sup1", operatorId: "opA" }),
    ]);
  });

  it("rejecting returns the notice to ISSUED and pushes the payment dates back by the time it was open", async () => {
    expect(await decide({ decision: "REJECTED" })).toMatchObject({
      ok: true,
      dispute: { status: "REJECTED" },
    });
    const n = world.w.notices.get(NOTICE_ID)!;
    expect(n).toMatchObject({ status: "ISSUED", pausedMs: 3 * DAY, amountCents: 2000 });
    expect(world.w.audit[0]).toMatchObject({ action: "dispute.rejected" });
    // Escalation would have been day 28; with 3 days paused it is day 31, so day 30 is still FJ$20.
    world.w.time = T0 + 30 * DAY;
    expect(
      await createNoticeCheckout(world.ports, owner, {
        orderId: "order-0001",
        noticeId: NOTICE_ID,
      }),
    ).toMatchObject({ ok: true, payment: { amountCents: 2000 } });
  });

  it("an admin can decide too", async () => {
    expect(await decide({}, { uid: "adm1", operatorId: "opA", role: "admin" })).toMatchObject({
      ok: true,
    });
  });

  it.each([
    ["an officer", { uid: "o", operatorId: "opA", role: "officer" }],
    ["finance", { uid: "f", operatorId: "opA", role: "finance" }],
    ["a viewer", { uid: "v", operatorId: "opA", role: "viewer" }],
    ["a driver (no claims)", { uid: "d" }],
    ["no role", { uid: "x", operatorId: "opA" }],
  ])("%s cannot decide", async (_n, who) => {
    expect(await decide({}, who)).toMatchObject({ ok: false, error: { reason: "NOT_A_DECIDER" } });
    expect(world.w.disputes.get(NOTICE_ID)!.status).toBe("OPEN");
  });

  it("another operator's supervisor cannot see or decide it", async () => {
    expect(await decide({}, { uid: "s2", operatorId: "opB", role: "supervisor" })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND", reason: "DISPUTE_NOT_FOUND" },
    });
    expect(world.w.notices.get(NOTICE_ID)!.status).toBe("DISPUTED");
  });

  it.each([
    ["a blank reason", { reason: "   " }, "INVALID_REASON"],
    ["a short reason", { reason: "no" }, "INVALID_REASON"],
    ["an unknown decision", { decision: "MAYBE" as never }, "INVALID_DECISION"],
    ["a missing notice id", { noticeId: "" }, "INVALID_NOTICE_ID"],
    ["an unknown dispute", { noticeId: "nope" }, "DISPUTE_NOT_FOUND"],
  ])("refuses %s", async (_n, over, reason) => {
    expect(await decide(over)).toMatchObject({ ok: false, error: { reason } });
    expect(world.w.disputes.get(NOTICE_ID)!.status).toBe("OPEN");
  });

  it("a dispute is decided once", async () => {
    await decide();
    expect(await decide({ decision: "REJECTED" })).toMatchObject({
      ok: false,
      error: { reason: "DISPUTE_ALREADY_DECIDED" },
    });
    expect(world.w.notices.get(NOTICE_ID)!.status).toBe("CANCELLED");
    expect(world.w.audit).toHaveLength(1);
  });

  it("a notice waived while the dispute was open cannot then be decided", async () => {
    world.w.notices.set(NOTICE_ID, notice({ status: "WAIVED" }));
    expect(await decide()).toMatchObject({ ok: false, error: { code: "FAILED_PRECONDITION" } });
    expect(world.w.disputes.get(NOTICE_ID)!.status).toBe("OPEN");
  });

  it("a rejected dispute cannot be filed again: the notice goes to payment", async () => {
    await decide({ decision: "REJECTED" });
    expect(
      await fileDispute(world.ports, owner, {
        noticeId: NOTICE_ID,
        reason: "Trying a second dispute.",
      }),
    ).toMatchObject({ ok: true, created: false, dispute: { status: "REJECTED" } });
    expect(world.w.notices.get(NOTICE_ID)!.status).toBe("ISSUED");
  });
});
