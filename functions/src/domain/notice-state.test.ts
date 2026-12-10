import { describe, expect, it } from "vitest";
import {
  isDuplicateNotice,
  isFirstOffence,
  type OffenceRecord,
  shouldVoidForPriorPayment,
  transitionNotice,
  type NoticeContext,
  type NoticeEvent,
  type NoticeKey,
  type NoticeState,
  type NoticeStatus,
} from "./notice-state";
import { createPolicy, type EnforcementPolicy } from "./policy";
import { DAY_MS, MINUTE_MS } from "./time";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const min = (n: number) => n * MINUTE_MS;
const day = (n: number) => n * DAY_MS;

const policyWith = (over: Partial<EnforcementPolicy> = {}): EnforcementPolicy => ({
  ...createPolicy({
    id: "pol",
    operatorId: "op",
    version: 4,
    effectiveFrom: 0,
    operatorType: "council",
    carGoneAction: "cancel",
    overrides: {
      offenceCodes: [
        { code: "OV1", description: "Overstay", penaltyCents: 5000 },
        { code: "ZN2", description: "Wrong zone", penaltyCents: 7501 },
      ],
    },
  }),
  ...over,
});

const ctx = (over: Partial<NoticeContext> = {}): NoticeContext => ({
  policy: policyWith(),
  ...over,
});

const key: NoticeKey = { plate: "LT1234", zoneId: "z1", overstayId: "s1" };

const notice = (over: Partial<NoticeState> = {}): NoticeState => ({
  status: "ISSUED",
  key,
  offenceCode: "OV1",
  policyVersion: 4,
  issuedAt: T0,
  baseAmountCents: 5000,
  amountCents: 5000,
  pausedMs: 0,
  ...over,
});

const run = (s: NoticeState | undefined, e: NoticeEvent, c: NoticeContext = ctx()) => {
  const r = transitionNotice(s, e, c);
  if (!r.ok) throw new Error(`${e.type}: ${r.error.reason}`);
  return r;
};

const frozen = <T extends object>(o: T): T => {
  Object.values(o).forEach((v) => v && typeof v === "object" && frozen(v));
  return Object.freeze(o);
};

describe("transition table (design §10.2): every status x event", () => {
  const now = T0 + min(1);
  const states: Record<NoticeStatus, NoticeState> = {
    ISSUED: notice(),
    CANCELLED_PARKING_PAID: notice({ status: "CANCELLED_PARKING_PAID" }),
    PAID: notice({ status: "PAID" }),
    DISPUTED: notice({ status: "DISPUTED", disputedAt: T0 + min(1) }),
    CANCELLED: notice({ status: "CANCELLED" }),
    ESCALATED: notice({ status: "ESCALATED", amountCents: 7500 }),
    REFERRED: notice({ status: "REFERRED", amountCents: 7500 }),
    VOID_PAID_BEFORE_NOTICE: notice({ status: "VOID_PAID_BEFORE_NOTICE" }),
    WAIVED: notice({ status: "WAIVED" }),
  };
  const events: Record<string, NoticeEvent> = {
    SUBMITTED: {
      type: "SUBMITTED",
      now,
      key,
      offenceCode: "OV1",
      photoCount: 2,
      plateConfirmed: true,
    },
    TICK: { type: "TICK", now },
    PARKING_AND_FEE_PAID: { type: "PARKING_AND_FEE_PAID", now },
    PENALTY_PAID: { type: "PENALTY_PAID", now },
    DISPUTE_FILED: { type: "DISPUTE_FILED", now },
    DISPUTE_UPHELD: { type: "DISPUTE_UPHELD", now, reason: "evidence unclear" },
    DISPUTE_REJECTED: { type: "DISPUTE_REJECTED", now, reason: "evidence clear" },
    PAYMENT_FOUND_BEFORE_NOTICE: {
      type: "PAYMENT_FOUND_BEFORE_NOTICE",
      now,
      paymentConfirmedAt: T0 - min(5),
    },
    WAIVED: { type: "WAIVED", now, approvedBy: ["admin1"] },
  };

  const open = ["ISSUED", "DISPUTED", "ESCALATED", "REFERRED"];
  const legal = new Set<string>([
    ...Object.keys(states).map((s) => `${s}:TICK`),
    "ISSUED:PARKING_AND_FEE_PAID",
    "ISSUED:PENALTY_PAID",
    "ESCALATED:PENALTY_PAID",
    "ISSUED:DISPUTE_FILED",
    "DISPUTED:DISPUTE_UPHELD",
    "DISPUTED:DISPUTE_REJECTED",
    ...open.map((s) => `${s}:PAYMENT_FOUND_BEFORE_NOTICE`),
    ...open.map((s) => `${s}:WAIVED`),
  ]);

  const cases = (Object.keys(states) as NoticeStatus[]).flatMap((status) =>
    Object.keys(events).map((name) => [status, name, legal.has(`${status}:${name}`)] as const),
  );

  it.each(cases)("%s + %s -> legal=%s", (status, name, isLegal) => {
    const r = transitionNotice(states[status], events[name] as NoticeEvent, ctx());
    if (isLegal) expect(r.ok).toBe(true);
    else expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
  });

  it("final statuses never change", () => {
    for (const status of [
      "CANCELLED_PARKING_PAID",
      "PAID",
      "CANCELLED",
      "VOID_PAID_BEFORE_NOTICE",
      "WAIVED",
    ] as const) {
      for (const name of Object.keys(events)) {
        const r = transitionNotice(states[status], events[name] as NoticeEvent, ctx());
        if (r.ok) expect(r.state.status).toBe(status); // only TICK is accepted, and it is a no-op
      }
    }
  });

  it.each(Object.keys(events).filter((n) => n !== "SUBMITTED"))(
    "%s with no notice is illegal",
    (name) => {
      const r = transitionNotice(undefined, events[name] as NoticeEvent, ctx());
      expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
    },
  );
});

describe("Book Now submission -> ISSUED (needs evidence)", () => {
  const submit = (over: Partial<Extract<NoticeEvent, { type: "SUBMITTED" }>> = {}, c = ctx()) =>
    transitionNotice(
      undefined,
      {
        type: "SUBMITTED",
        now: T0,
        key,
        offenceCode: "OV1",
        photoCount: 2,
        plateConfirmed: true,
        ...over,
      },
      c,
    );

  it("issues with the offence's penalty and the policy version applied", () => {
    expect(submit()).toEqual({
      ok: true,
      state: {
        status: "ISSUED",
        key,
        offenceCode: "OV1",
        policyVersion: 4,
        issuedAt: T0,
        baseAmountCents: 5000,
        amountCents: 5000,
        pausedMs: 0,
      },
      effects: [],
    });
  });

  it.each([
    [0, false],
    [1, false],
    [2, true],
    [5, true],
  ])("with %d photo(s) -> allowed=%s", (photoCount, allowed) => {
    const r = submit({ photoCount });
    expect(r.ok).toBe(allowed);
    if (!r.ok)
      expect(r.error).toMatchObject({ code: "NOT_ALLOWED", reason: "INSUFFICIENT_EVIDENCE" });
  });

  it("never issues from an unconfirmed plate read", () => {
    expect(submit({ plateConfirmed: false })).toMatchObject({
      ok: false,
      error: { reason: "PLATE_NOT_CONFIRMED" },
    });
  });

  it("is refused when Book Now is disabled", () => {
    expect(submit({}, ctx({ policy: policyWith({ bookNowEnabled: false }) }))).toMatchObject({
      ok: false,
      error: { reason: "BOOK_NOW_DISABLED" },
    });
  });

  it("rejects an offence code the operator does not have", () => {
    expect(submit({ offenceCode: "NOPE" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_EVENT", reason: "UNKNOWN_OFFENCE_CODE" },
    });
  });

  it("works for an unregistered plate: only the normalised plate is needed", () => {
    const k = { plate: "ZZ9999", zoneId: "z1", overstayId: "first-seen-2026-12-10" };
    expect(submit({ key: k }).ok).toBe(true);
  });
});

describe("first-offence warning (policy.firstOffenceWarning, §7.3)", () => {
  const warnCtx = (offenceHistory?: readonly OffenceRecord[]) =>
    ctx({ policy: policyWith({ firstOffenceWarning: true }), offenceHistory });
  const submit = (c: NoticeContext, plate = key.plate) =>
    transitionNotice(
      undefined,
      {
        type: "SUBMITTED",
        now: T0,
        key: { ...key, plate },
        offenceCode: "OV1",
        photoCount: 2,
        plateConfirmed: true,
      },
      c,
    );

  it("first offence: no notice, a warning outcome instead", () => {
    expect(submit(warnCtx([]))).toMatchObject({
      ok: false,
      error: { code: "NOT_ALLOWED", reason: "FIRST_OFFENCE_WARNING" },
    });
  });

  it("history is required, so a penalty is never issued by omission", () => {
    expect(submit(warnCtx(undefined))).toMatchObject({
      ok: false,
      error: { reason: "OFFENCE_HISTORY_REQUIRED" },
    });
  });

  it.each<[string, OffenceRecord["outcome"], boolean]>([
    ["a prior issued notice", "ISSUED", false],
    ["a prior paid notice", "PAID", false],
    ["a prior referred notice", "REFERRED", false],
    ["a prior warning", "WARNING", false],
    ["a prior voided notice", "VOID_PAID_BEFORE_NOTICE", true],
    ["a prior waived notice", "WAIVED", true],
    ["a prior cancelled notice", "CANCELLED", true],
    ["a prior parking-paid cancellation", "CANCELLED_PARKING_PAID", true],
  ])("with %s, first offence = %s", (_n, outcome, first) => {
    const history: OffenceRecord[] = [{ plate: key.plate, outcome }];
    expect(isFirstOffence(history, key.plate)).toBe(first);
    expect(submit(warnCtx(history)).ok).toBe(!first);
  });

  it("another plate's history does not count", () => {
    expect(submit(warnCtx([{ plate: "XX0000", outcome: "ISSUED" }])).ok).toBe(false);
  });

  it("with the setting off, history is ignored and a notice is issued", () => {
    expect(submit(ctx({ offenceHistory: [] })).ok).toBe(true);
  });
});

describe("duplicate notices (§10.4: same plate, zone and overstay)", () => {
  const existing: NoticeKey[] = [key];

  it.each([
    ["identical key", key, true],
    ["different plate", { ...key, plate: "LT1235" }, false],
    ["different zone", { ...key, zoneId: "z2" }, false],
    ["different overstay (later expiry of the same car)", { ...key, overstayId: "s2" }, false],
  ])("%s -> duplicate=%s", (_n, candidate, dup) => {
    expect(isDuplicateNotice(existing, candidate)).toBe(dup);
    const r = transitionNotice(
      undefined,
      {
        type: "SUBMITTED",
        now: T0,
        key: candidate,
        offenceCode: "OV1",
        photoCount: 2,
        plateConfirmed: true,
      },
      ctx({ existingNotices: existing }),
    );
    expect(r.ok).toBe(!dup);
    if (!r.ok) expect(r.error.reason).toBe("DUPLICATE_NOTICE");
  });

  it("an empty list never blocks", () => {
    expect(isDuplicateNotice([], key)).toBe(false);
  });
});

describe("pay parking + admin fee within the pay-after-booking window (10 min)", () => {
  it("cancels the notice and asks for the admin fee", () => {
    expect(run(notice(), { type: "PARKING_AND_FEE_PAID", now: T0 + min(4) })).toEqual({
      ok: true,
      state: notice({ status: "CANCELLED_PARKING_PAID" }),
      effects: [{ type: "COLLECT_ADMIN_FEE", amountCents: 500 }],
    });
  });

  it("is still allowed at the last instant of the window", () => {
    expect(
      transitionNotice(notice(), { type: "PARKING_AND_FEE_PAID", now: T0 + min(10) }, ctx()).ok,
    ).toBe(true);
  });

  it("is refused 1 ms later", () => {
    expect(
      transitionNotice(notice(), { type: "PARKING_AND_FEE_PAID", now: T0 + min(10) + 1 }, ctx()),
    ).toMatchObject({
      ok: false,
      error: { code: "WINDOW_CLOSED", reason: "PAY_AFTER_BOOKING_WINDOW_CLOSED" },
    });
  });

  it("follows the operator's window and fee", () => {
    const c = ctx({ policy: policyWith({ payAfterBookingWindowMinutes: 20, adminFeeCents: 800 }) });
    const r = run(notice(), { type: "PARKING_AND_FEE_PAID", now: T0 + min(20) }, c);
    expect(r.effects).toEqual([{ type: "COLLECT_ADMIN_FEE", amountCents: 800 }]);
  });
});

describe("penalty payment", () => {
  it("ISSUED -> PAID at the base amount", () => {
    expect(run(notice(), { type: "PENALTY_PAID", now: T0 + day(3) })).toEqual({
      ok: true,
      state: notice({ status: "PAID" }),
      effects: [{ type: "COLLECT_PENALTY", amountCents: 5000 }],
    });
  });

  it("ESCALATED -> PAID at the escalated amount", () => {
    const s = notice({ status: "ESCALATED", amountCents: 7500 });
    const r = run(s, { type: "PENALTY_PAID", now: T0 + day(30) });
    expect(r.state.status).toBe("PAID");
    expect(r.effects).toEqual([{ type: "COLLECT_PENALTY", amountCents: 7500 }]);
  });

  it("a payment after the escalation date but before the tick is judged at the escalated amount", () => {
    const r = run(notice(), { type: "PENALTY_PAID", now: T0 + day(28) + 1 });
    expect(r.effects).toEqual([{ type: "COLLECT_PENALTY", amountCents: 7500 }]);
  });

  it("a payment on the escalation date itself is still at the base amount", () => {
    const r = run(notice(), { type: "PENALTY_PAID", now: T0 + day(28) });
    expect(r.effects).toEqual([{ type: "COLLECT_PENALTY", amountCents: 5000 }]);
  });

  it("a REFERRED notice cannot be paid through the state machine, even if the tick is late", () => {
    const r = transitionNotice(notice(), { type: "PENALTY_PAID", now: T0 + day(56) + 1 }, ctx());
    expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
  });
});

describe("escalation (+50% after 28 days) and referral (after 56 days)", () => {
  const tick = (s: NoticeState, now: number) => run(s, { type: "TICK", now });

  it.each([
    ["1 ms before the escalation date", T0 + day(28) - 1, "ISSUED", 5000],
    ["on the escalation date", T0 + day(28), "ISSUED", 5000],
    ["1 ms after", T0 + day(28) + 1, "ESCALATED", 7500],
  ] as const)("%s -> %s at %d", (_n, now, status, amount) => {
    const r = tick(notice(), now);
    expect(r.state).toMatchObject({ status, amountCents: amount, baseAmountCents: 5000 });
  });

  it("rounds the escalated amount half-up", () => {
    const s = notice({ offenceCode: "ZN2", baseAmountCents: 7501, amountCents: 7501 });
    expect(tick(s, T0 + day(29)).state.amountCents).toBe(11252); // 11251.5 -> 11252
  });

  it("uses the operator's escalation percentage and day count", () => {
    const c = ctx({
      policy: policyWith({
        escalation: { afterDays: 14, increasePercent: 20 },
        referralAfterDays: 30,
      }),
    });
    expect(run(notice(), { type: "TICK", now: T0 + day(15) }, c).state.amountCents).toBe(6000);
  });

  it.each([
    ["on the referral date", T0 + day(56), "ESCALATED", 0],
    ["1 ms after", T0 + day(56) + 1, "REFERRED", 1],
  ] as const)("ESCALATED %s -> %s", (_n, now, status, effects) => {
    const r = tick(notice({ status: "ESCALATED", amountCents: 7500 }), now);
    expect(r.state.status).toBe(status);
    expect(r.effects).toHaveLength(effects);
  });

  it("a late tick takes ISSUED through ESCALATED to REFERRED in one go", () => {
    const r = tick(notice(), T0 + day(90));
    expect(r.state).toMatchObject({ status: "REFERRED", amountCents: 7500 });
    expect(r.effects).toEqual([{ type: "REFER_FOR_COLLECTION" }]);
  });

  it("a REFERRED notice stays referred and keeps its amount", () => {
    const s = notice({ status: "REFERRED", amountCents: 7500 });
    expect(tick(s, T0 + day(400)).state).toEqual(s);
  });
});

describe("disputes (14-day window; the dispute clock stops while open)", () => {
  it.each([
    ["on the last day", T0 + day(14), true],
    ["1 ms too late", T0 + day(14) + 1, false],
    ["straight away", T0, true],
  ])("filing %s -> allowed=%s", (_n, now, allowed) => {
    const r = transitionNotice(notice(), { type: "DISPUTE_FILED", now }, ctx());
    expect(r.ok).toBe(allowed);
    if (!r.ok)
      expect(r.error).toMatchObject({ code: "WINDOW_CLOSED", reason: "DISPUTE_WINDOW_CLOSED" });
    if (r.ok) expect(r.state).toMatchObject({ status: "DISPUTED", disputedAt: now });
  });

  it("nothing escalates or refers while DISPUTED", () => {
    const s = notice({ status: "DISPUTED", disputedAt: T0 + day(5) });
    expect(run(s, { type: "TICK", now: T0 + day(400) }).state).toEqual(s);
  });

  it("upheld -> CANCELLED, clearing the open dispute", () => {
    const s = notice({ status: "DISPUTED", disputedAt: T0 + day(5) });
    const r = run(s, { type: "DISPUTE_UPHELD", now: T0 + day(9), reason: "photo shows paid bay" });
    expect(r.state).toEqual(notice({ status: "CANCELLED" }));
  });

  it("rejected -> ISSUED, with the time spent disputed added to the deadlines", () => {
    const s = notice({ status: "DISPUTED", disputedAt: T0 + day(5) });
    const r = run(s, { type: "DISPUTE_REJECTED", now: T0 + day(15), reason: "evidence is clear" });
    expect(r.state).toEqual(notice({ status: "ISSUED", pausedMs: day(10) }));
  });

  it("the paused deadlines: escalation moves from day 28 to day 38", () => {
    const issued = notice({ pausedMs: day(10) });
    expect(run(issued, { type: "TICK", now: T0 + day(38) }).state.status).toBe("ISSUED");
    expect(run(issued, { type: "TICK", now: T0 + day(38) + 1 }).state.status).toBe("ESCALATED");
    // referral moves from day 56 to day 66
    const esc = notice({ status: "ESCALATED", amountCents: 7500, pausedMs: day(10) });
    expect(run(esc, { type: "TICK", now: T0 + day(66) }).state.status).toBe("ESCALATED");
    expect(run(esc, { type: "TICK", now: T0 + day(66) + 1 }).state.status).toBe("REFERRED");
  });

  it("a second dispute within the original window accumulates the paused time", () => {
    let r = run(notice(), { type: "DISPUTE_FILED", now: T0 + day(2) });
    r = run(r.state, { type: "DISPUTE_REJECTED", now: T0 + day(4), reason: "r1" });
    expect(r.state.pausedMs).toBe(day(2));
    r = run(r.state, { type: "DISPUTE_FILED", now: T0 + day(6) });
    r = run(r.state, { type: "DISPUTE_REJECTED", now: T0 + day(9), reason: "r2" });
    expect(r.state.pausedMs).toBe(day(5));
  });

  it("the dispute window itself is not extended: no new dispute after day 14", () => {
    const rejected = notice({ pausedMs: day(20) });
    expect(
      transitionNotice(rejected, { type: "DISPUTE_FILED", now: T0 + day(15) }, ctx()),
    ).toMatchObject({
      ok: false,
      error: { code: "WINDOW_CLOSED" },
    });
  });

  it.each(["", "   "])("a decision needs a reason (%j)", (reason) => {
    const s = notice({ status: "DISPUTED", disputedAt: T0 });
    for (const type of ["DISPUTE_UPHELD", "DISPUTE_REJECTED"] as const) {
      expect(transitionNotice(s, { type, now: T0 + day(1), reason }, ctx())).toMatchObject({
        ok: false,
        error: { code: "INVALID_EVENT", reason: "REASON_REQUIRED" },
      });
    }
  });
});

describe("payment found before the notice (§10.4: server timestamp decides)", () => {
  it.each([
    ["well before", T0 - min(30), true],
    ["1 ms before", T0 - 1, true],
    ["at the same instant", T0, false],
    ["after", T0 + 1, false],
  ])("payment %s the notice -> void=%s", (_n, paymentConfirmedAt, voids) => {
    expect(shouldVoidForPriorPayment(paymentConfirmedAt, T0)).toBe(voids);
    const r = transitionNotice(
      notice(),
      { type: "PAYMENT_FOUND_BEFORE_NOTICE", now: T0 + min(2), paymentConfirmedAt },
      ctx(),
    );
    expect(r.ok).toBe(voids);
    if (r.ok) expect(r.state.status).toBe("VOID_PAID_BEFORE_NOTICE");
    else
      expect(r.error).toMatchObject({ code: "INVALID_EVENT", reason: "PAYMENT_NOT_BEFORE_NOTICE" });
  });

  it("voids from any open status, clearing a dispute", () => {
    const disputed = notice({ status: "DISPUTED", disputedAt: T0 + day(1) });
    const r = run(disputed, {
      type: "PAYMENT_FOUND_BEFORE_NOTICE",
      now: T0 + day(2),
      paymentConfirmedAt: T0 - 1,
    });
    expect(r.state).toEqual(notice({ status: "VOID_PAID_BEFORE_NOTICE" }));
  });

  it("a stale notice past its referral date is voided without a referral effect", () => {
    const r = run(notice({ status: "ESCALATED", amountCents: 7500 }), {
      type: "PAYMENT_FOUND_BEFORE_NOTICE",
      now: T0 + day(365),
      paymentConfirmedAt: T0 - 1,
    });
    expect(r.state.status).toBe("VOID_PAID_BEFORE_NOTICE");
    expect(r.effects).toEqual([]);
  });

  it("a payment that does not predate the notice is rejected, even on a stale notice", () => {
    const r = transitionNotice(
      notice(),
      { type: "PAYMENT_FOUND_BEFORE_NOTICE", now: T0 + day(365), paymentConfirmedAt: T0 + 1 },
      ctx(),
    );
    expect(r.ok).toBe(false);
  });
});

describe("waivers (a second approver above the operator's threshold)", () => {
  const waive = (s: NoticeState, approvedBy: string[], policy = policyWith()) =>
    transitionNotice(s, { type: "WAIVED", now: T0 + day(1), approvedBy }, { policy });

  it("needs at least one approver", () => {
    expect(waive(notice(), [])).toMatchObject({
      ok: false,
      error: { reason: "APPROVER_REQUIRED" },
    });
    expect(waive(notice(), ["  "])).toMatchObject({
      ok: false,
      error: { reason: "APPROVER_REQUIRED" },
    });
  });

  it("with no threshold set, one approver is enough for any amount", () => {
    expect(waive(notice({ amountCents: 9_999_999 }), ["a"]).ok).toBe(true);
  });

  describe("with a FJ$100 threshold", () => {
    const policy = policyWith({ waiverSecondApprovalAboveCents: 10_000 });
    it.each([
      ["below, one approver", 5000, ["a"], true],
      ["exactly at the threshold, one approver", 10_000, ["a"], true],
      ["above, one approver", 10_001, ["a"], false],
      ["above, the same person twice", 10_001, ["a", "a"], false],
      ["above, two different approvers", 10_001, ["a", "b"], true],
    ])("%s -> allowed=%s", (_n, amountCents, approvers, allowed) => {
      const r = waive(notice({ amountCents }), approvers, policy);
      expect(r.ok).toBe(allowed);
      if (!r.ok)
        expect(r.error).toMatchObject({ code: "NOT_ALLOWED", reason: "SECOND_APPROVER_REQUIRED" });
    });

    it("judges the CURRENT amount: an escalation can push a waiver over the threshold", () => {
      const base = 7000;
      const issued = notice({ baseAmountCents: base, amountCents: base });
      expect(waive(issued, ["a"], policy).ok).toBe(true);
      const escalated = notice({ status: "ESCALATED", baseAmountCents: base, amountCents: 10_500 });
      expect(waive(escalated, ["a"], policy).ok).toBe(false);
    });
  });

  it.each(["ISSUED", "DISPUTED", "ESCALATED", "REFERRED"] as const)("waives from %s", (status) => {
    const s = notice({ status, disputedAt: status === "DISPUTED" ? T0 : undefined });
    expect(waive(s, ["a"])).toMatchObject({ ok: true, state: { status: "WAIVED" } });
  });
});

describe("policy version", () => {
  it("rejects events judged under a different policy version than the notice stores", () => {
    const r = transitionNotice(
      notice(),
      { type: "TICK", now: T0 },
      { policy: policyWith({ version: 5 }) },
    );
    expect(r).toMatchObject({
      ok: false,
      error: { code: "INVALID_EVENT", reason: "POLICY_VERSION_MISMATCH" },
    });
  });
});

describe("purity", () => {
  it("does not mutate the input state", () => {
    const s = frozen(notice());
    const r = transitionNotice(s, { type: "TICK", now: T0 + day(30) }, ctx());
    expect(r.ok && r.state).not.toBe(s);
    expect(s.status).toBe("ISSUED");
  });
});

describe("full lifecycle: issued -> disputed -> rejected -> escalated -> paid", () => {
  it("walks the path", () => {
    let r = run(undefined, {
      type: "SUBMITTED",
      now: T0,
      key,
      offenceCode: "OV1",
      photoCount: 2,
      plateConfirmed: true,
    });
    r = run(r.state, { type: "DISPUTE_FILED", now: T0 + day(3) });
    expect(r.state.status).toBe("DISPUTED");
    r = run(r.state, {
      type: "DISPUTE_REJECTED",
      now: T0 + day(10),
      reason: "photos show the overstay",
    });
    expect(r.state).toMatchObject({ status: "ISSUED", pausedMs: day(7) });
    r = run(r.state, { type: "TICK", now: T0 + day(36) });
    expect(r.state.status).toBe("ESCALATED");
    r = run(r.state, { type: "PENALTY_PAID", now: T0 + day(40) });
    expect(r.state.status).toBe("PAID");
    expect(r.effects).toEqual([{ type: "COLLECT_PENALTY", amountCents: 7500 }]);
  });
});
