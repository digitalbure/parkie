import { describe, expect, it } from "vitest";
import { createPolicy } from "./policy";
import type { CarGoneAction, EnforcementPolicy, OperatorType } from "./policy";
import {
  transitionSession,
  type SessionContext,
  type SessionEvent,
  type SessionState,
  type SessionStatus,
} from "./session-state";
import { MINUTE_MS } from "./time";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const min = (n: number) => n * MINUTE_MS;
const END = T0 + min(60);

const policyFor = (
  type: OperatorType = "council",
  carGone: CarGoneAction = "cancel",
  overrides: Partial<EnforcementPolicy> = {},
): EnforcementPolicy => ({
  ...createPolicy({
    id: "p",
    operatorId: "op",
    version: 1,
    effectiveFrom: 0,
    operatorType: type,
    carGoneAction: carGone,
  }),
  ...overrides,
});

const ctx = (over: Partial<SessionContext> = {}): SessionContext => ({
  policy: policyFor(),
  ...over,
});

const state = (over: Partial<SessionState> = {}): SessionState => ({
  status: "ACTIVE",
  startAt: T0,
  endAt: END,
  delayedBooking: "NONE",
  ...over,
});

/** Deep-frozen so any mutation by the transition function throws. */
const frozen = <T extends object>(o: T): T => {
  Object.values(o).forEach((v) => v && typeof v === "object" && frozen(v));
  return Object.freeze(o);
};

describe("transition table (design §10.1): every status x event", () => {
  const GRACE_END = END + min(10);
  const states: Record<SessionStatus, SessionState> = {
    ACTIVE: state({ status: "ACTIVE" }),
    EXPIRING: state({ status: "EXPIRING" }),
    EXPIRED: state({ status: "EXPIRED" }),
    ENDED: state({ status: "ENDED" }),
    GRACE: state({ status: "GRACE", graceEndsAt: GRACE_END, delayedBooking: "OPEN" }),
  };
  const events: Record<string, SessionEvent> = {
    PAYMENT_CONFIRMED: { type: "PAYMENT_CONFIRMED", startAt: T0, endAt: END },
    TICK: { type: "TICK", now: T0 },
    EXTENDED: { type: "EXTENDED", newEndAt: END + min(30) },
    ENDED_EARLY: { type: "ENDED_EARLY", refundAllowed: true },
    DELAYED_BOOKING_STARTED: { type: "DELAYED_BOOKING_STARTED", now: END + min(1) },
    GRACE_PAID: { type: "GRACE_PAID", now: END + min(2), newEndAt: END + min(60) },
    CAR_GONE: { type: "CAR_GONE" },
  };

  // Legal (status, event) pairs; every other combination must be rejected as ILLEGAL_TRANSITION.
  const legal = new Set([
    "ACTIVE:TICK",
    "EXPIRING:TICK",
    "EXPIRED:TICK",
    "ENDED:TICK",
    "GRACE:TICK",
    "ACTIVE:EXTENDED",
    "EXPIRING:EXTENDED",
    "ACTIVE:ENDED_EARLY",
    "EXPIRED:DELAYED_BOOKING_STARTED",
    "GRACE:GRACE_PAID",
  ]);

  const cases = (Object.keys(states) as SessionStatus[]).flatMap((status) =>
    Object.keys(events).map((name) => [status, name, legal.has(`${status}:${name}`)] as const),
  );

  it.each(cases)("%s + %s -> legal=%s", (status, name, isLegal) => {
    const r = transitionSession(states[status], events[name] as SessionEvent, ctx());
    if (isLegal) {
      expect(r.ok).toBe(true);
    } else {
      expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
    }
  });

  it.each(Object.keys(events).filter((n) => n !== "PAYMENT_CONFIRMED"))(
    "%s with no session is illegal",
    (name) => {
      const r = transitionSession(undefined, events[name] as SessionEvent, ctx());
      expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
    },
  );
});

describe("payment confirmed -> ACTIVE", () => {
  it("starts an active session", () => {
    expect(
      transitionSession(undefined, { type: "PAYMENT_CONFIRMED", startAt: T0, endAt: END }, ctx()),
    ).toEqual({
      ok: true,
      state: { status: "ACTIVE", startAt: T0, endAt: END, delayedBooking: "NONE" },
      effects: [],
    });
  });

  it.each([END, END - 1])("rejects an end time of %d (not after start)", (endAt) => {
    const r = transitionSession(
      undefined,
      { type: "PAYMENT_CONFIRMED", startAt: END, endAt },
      ctx(),
    );
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_EVENT" } });
  });
});

describe("TICK: ACTIVE -> EXPIRING -> EXPIRED (threshold 10 min)", () => {
  const next = (s: SessionState, now: number, c = ctx()) => {
    const r = transitionSession(s, { type: "TICK", now }, c);
    if (!r.ok) throw new Error(r.error.reason);
    return r.state.status;
  };

  it.each([
    ["well before the threshold", END - min(30), "ACTIVE"],
    ["1 ms outside the threshold", END - min(10) - 1, "ACTIVE"],
    ["exactly at the threshold (time left = 10 min)", END - min(10), "EXPIRING"],
    ["inside the threshold", END - min(1), "EXPIRING"],
    ["at the end instant: paid-until has not passed", END, "EXPIRING"],
    ["1 ms after the end", END + 1, "EXPIRED"],
    ["long after the end (a tick can skip EXPIRING)", END + min(500), "EXPIRED"],
  ])("ACTIVE, %s -> %s", (_n, now, expected) => {
    expect(next(state(), now)).toBe(expected);
  });

  it.each([
    ["still within the threshold", END - min(1), "EXPIRING"],
    ["at the end instant", END, "EXPIRING"],
    ["after the end", END + 1, "EXPIRED"],
  ])("EXPIRING, %s -> %s", (_n, now, expected) => {
    expect(next(state({ status: "EXPIRING" }), now)).toBe(expected);
  });

  it("uses the operator's threshold", () => {
    const c = ctx({ policy: policyFor("council", "cancel", { expiringThresholdMinutes: 5 }) });
    expect(next(state(), END - min(6), c)).toBe("ACTIVE");
    expect(next(state(), END - min(5), c)).toBe("EXPIRING");
  });

  it("is a no-op, with no effects, when nothing is due", () => {
    const s = state();
    expect(transitionSession(s, { type: "TICK", now: T0 }, ctx())).toEqual({
      ok: true,
      state: s,
      effects: [],
    });
  });

  it.each(["EXPIRED", "ENDED"] as const)("%s is unaffected by later ticks", (status) => {
    expect(next(state({ status }), END + min(1000))).toBe(status);
  });
});

describe("extension", () => {
  it.each(["ACTIVE", "EXPIRING"] as const)(
    "%s -> ACTIVE with the same session and a new end",
    (status) => {
      const r = transitionSession(
        state({ status }),
        { type: "EXTENDED", newEndAt: END + min(45) },
        ctx(),
      );
      expect(r).toEqual({
        ok: true,
        state: state({ status: "ACTIVE", endAt: END + min(45) }),
        effects: [],
      });
    },
  );

  it.each([END, END - 1])("rejects a new end of %d that is not later", (newEndAt) => {
    const r = transitionSession(state(), { type: "EXTENDED", newEndAt }, ctx());
    expect(r).toMatchObject({
      ok: false,
      error: { code: "INVALID_EVENT", reason: "END_NOT_LATER" },
    });
  });

  it("accepts a payment that lands after the end but before the tick (server timestamp decides)", () => {
    // Status is still EXPIRING because the expiry tick has not run yet.
    const r = transitionSession(
      state({ status: "EXPIRING" }),
      { type: "EXTENDED", newEndAt: END + min(30) },
      ctx(),
    );
    expect(r.ok && r.state.status).toBe("ACTIVE");
  });

  it.each(["EXPIRED", "ENDED", "GRACE"] as const)("is not allowed from %s", (status) => {
    const r = transitionSession(
      state({ status }),
      { type: "EXTENDED", newEndAt: END + min(45) },
      ctx(),
    );
    expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
  });
});

describe("driver ends early", () => {
  it.each([
    [true, [{ type: "REFUND" }]],
    [false, []],
  ])("ACTIVE -> ENDED, refundAllowed=%s -> effects %j", (refundAllowed, effects) => {
    const r = transitionSession(state(), { type: "ENDED_EARLY", refundAllowed }, ctx());
    expect(r).toEqual({ ok: true, state: state({ status: "ENDED" }), effects });
  });

  it("is only allowed from ACTIVE, exactly as the table lists it (not EXPIRING)", () => {
    const r = transitionSession(
      state({ status: "EXPIRING" }),
      { type: "ENDED_EARLY", refundAllowed: true },
      ctx(),
    );
    expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
  });
});

describe("Delayed Booking: EXPIRED -> GRACE", () => {
  const expired = state({ status: "EXPIRED" });
  const start = (s: SessionState, c: SessionContext, now = END + min(2)) =>
    transitionSession(s, { type: "DELAYED_BOOKING_STARTED", now }, c);

  it.each([5, 10, 15, 20, 30] as const)(
    "a %d-minute window ends %d minutes after the officer starts it",
    (w) => {
      const c = ctx({ policy: policyFor("council", "cancel", { delayedBookingWindowMinutes: w }) });
      const now = END + min(2);
      const r = start(expired, c, now);
      expect(r).toEqual({
        ok: true,
        state: { ...expired, status: "GRACE", graceEndsAt: now + min(w), delayedBooking: "OPEN" },
        effects: [{ type: "START_DELAYED_BOOKING", expiresAt: now + min(w) }],
      });
    },
  );

  it("keeps the original end time (the driver is charged from it)", () => {
    const r = start(expired, ctx());
    expect(r.ok && r.state.endAt).toBe(END);
  });

  it.each([
    [0, true],
    [2, true],
    [3, false], // "3, then Book Now only"
    [10, false],
  ])("with %d already used this month -> allowed=%s", (used, allowed) => {
    const r = start(expired, ctx({ delayedBookingsUsedThisMonth: used }));
    expect(r.ok).toBe(allowed);
    if (!r.ok) {
      expect(r.error).toMatchObject({ code: "NOT_ALLOWED", reason: "DELAYED_BOOKING_LIMIT" });
    }
  });

  it("is refused when the operator has disabled it", () => {
    const c = ctx({ policy: policyFor("council", "cancel", { delayedBookingEnabled: false }) });
    expect(start(expired, c)).toMatchObject({
      ok: false,
      error: { code: "NOT_ALLOWED", reason: "DELAYED_BOOKING_DISABLED" },
    });
  });

  it.each(["AWAITING_OFFICER", "CLOSED", "OPEN"] as const)(
    "a second officer cannot start another when the booking is already %s",
    (delayedBooking) => {
      const r = start(state({ status: "EXPIRED", delayedBooking }), ctx());
      expect(r).toMatchObject({
        ok: false,
        error: { code: "NOT_ALLOWED", reason: "DELAYED_BOOKING_ALREADY_RUN" },
      });
    },
  );

  it("may run again if an earlier one was paid and the session expired again (monthly limit still applies)", () => {
    expect(start(state({ status: "EXPIRED", delayedBooking: "RESOLVED" }), ctx()).ok).toBe(true);
    expect(
      start(
        state({ status: "EXPIRED", delayedBooking: "RESOLVED" }),
        ctx({ delayedBookingsUsedThisMonth: 3 }),
      ).ok,
    ).toBe(false);
  });
});

describe("GRACE: driver pays within the window -> ACTIVE", () => {
  const GRACE_END = END + min(12);
  const grace = state({ status: "GRACE", graceEndsAt: GRACE_END, delayedBooking: "OPEN" });
  const pay = (now: number, newEndAt = END + min(60)) =>
    transitionSession(grace, { type: "GRACE_PAID", now, newEndAt }, ctx());

  it("resumes the same session, charged from the original end time", () => {
    expect(pay(END + min(5))).toEqual({
      ok: true,
      state: { status: "ACTIVE", startAt: T0, endAt: END + min(60), delayedBooking: "RESOLVED" },
      effects: [{ type: "RESOLVE_DELAYED_BOOKING", chargeFromMs: END }],
    });
  });

  it("accepts payment at exactly the last instant of the window", () => {
    expect(pay(GRACE_END).ok).toBe(true);
  });

  it("rejects payment 1 ms after the window", () => {
    expect(pay(GRACE_END + 1)).toMatchObject({
      ok: false,
      error: { code: "WINDOW_CLOSED", reason: "GRACE_WINDOW_CLOSED" },
    });
  });

  it.each([END, END - min(5)])(
    "rejects a new end of %d that is not after the original end",
    (newEndAt) => {
      expect(pay(END + min(5), newEndAt)).toMatchObject({
        ok: false,
        error: { code: "INVALID_EVENT" },
      });
    },
  );
});

describe("GRACE: window ends unpaid -> EXPIRED", () => {
  const GRACE_END = END + min(12);
  const grace = state({ status: "GRACE", graceEndsAt: GRACE_END, delayedBooking: "OPEN" });
  const tickAt = (now: number, policy: EnforcementPolicy) =>
    transitionSession(grace, { type: "TICK", now }, ctx({ policy }));

  it.each([GRACE_END - 1, GRACE_END])("tick at %d: the window has not ended yet", (now) => {
    const r = tickAt(now, policyFor());
    expect(r).toEqual({ ok: true, state: grace, effects: [] });
  });

  it("private operator default: auto-issues the notice", () => {
    const r = tickAt(GRACE_END + 1, policyFor("private"));
    expect(r).toEqual({
      ok: true,
      state: { status: "EXPIRED", startAt: T0, endAt: END, delayedBooking: "CLOSED" },
      effects: [{ type: "ISSUE_NOTICE" }],
    });
  });

  it("council default: puts the car on the officer's revisit list", () => {
    const r = tickAt(GRACE_END + 1, policyFor("council"));
    expect(r).toEqual({
      ok: true,
      state: { status: "EXPIRED", startAt: T0, endAt: END, delayedBooking: "AWAITING_OFFICER" },
      effects: [{ type: "ADD_TO_REVISIT_LIST" }],
    });
  });

  it("follows an explicit operator override either way", () => {
    expect(
      tickAt(
        GRACE_END + 1,
        policyFor("council", "cancel", { onDelayedBookingExpiry: "autoIssue" }),
      ),
    ).toMatchObject({
      effects: [{ type: "ISSUE_NOTICE" }],
    });
    expect(
      tickAt(
        GRACE_END + 1,
        policyFor("private", "cancel", { onDelayedBookingExpiry: "officerConfirms" }),
      ),
    ).toMatchObject({
      effects: [{ type: "ADD_TO_REVISIT_LIST" }],
    });
  });
});

describe("car gone (§10.4: the operator setting decides once the booking expired unpaid)", () => {
  const awaiting = state({ status: "EXPIRED", delayedBooking: "AWAITING_OFFICER" });

  it.each([
    ["issueOnEvidence", "ISSUE_NOTICE_ON_EVIDENCE"],
    ["cancel", "CANCEL_DELAYED_BOOKING"],
  ] as const)("setting %s -> %s", (setting, effect) => {
    const c = ctx({ policy: policyFor("council", setting) });
    expect(transitionSession(awaiting, { type: "CAR_GONE" }, c)).toEqual({
      ok: true,
      state: { ...awaiting, delayedBooking: "CLOSED" },
      effects: [{ type: effect }],
    });
  });

  it("while still in GRACE the delayed booking stays open: car-gone is not applied", () => {
    const grace = state({ status: "GRACE", graceEndsAt: END + min(10), delayedBooking: "OPEN" });
    expect(transitionSession(grace, { type: "CAR_GONE" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "ILLEGAL_TRANSITION" },
    });
  });

  it.each(["NONE", "RESOLVED", "CLOSED", "OPEN"] as const)(
    "is not applicable when the delayed booking is %s (e.g. already auto-issued: no duplicate notice)",
    (delayedBooking) => {
      const r = transitionSession(
        state({ status: "EXPIRED", delayedBooking }),
        { type: "CAR_GONE" },
        ctx(),
      );
      expect(r).toMatchObject({ ok: false, error: { code: "ILLEGAL_TRANSITION" } });
    },
  );

  it("cannot be applied twice", () => {
    const first = transitionSession(awaiting, { type: "CAR_GONE" }, ctx());
    if (!first.ok) throw new Error("setup failed");
    expect(transitionSession(first.state, { type: "CAR_GONE" }, ctx()).ok).toBe(false);
  });
});

describe("purity", () => {
  it("does not mutate the input state, and returns a new object", () => {
    const s = frozen(state());
    const r = transitionSession(s, { type: "TICK", now: END + min(1) }, ctx());
    expect(r.ok && r.state).not.toBe(s);
    expect(s.status).toBe("ACTIVE");
  });
});

describe("full lifecycle: pay -> expiring -> expired -> delayed booking -> unpaid -> car gone", () => {
  it("walks the happy-and-unhappy path with server ticks", () => {
    const c = ctx({ policy: policyFor("council", "issueOnEvidence") });
    const run = (s: SessionState | undefined, e: SessionEvent) => {
      const r = transitionSession(s, e, c);
      if (!r.ok) throw new Error(`${e.type}: ${r.error.reason}`);
      return r;
    };
    let r = run(undefined, { type: "PAYMENT_CONFIRMED", startAt: T0, endAt: END });
    r = run(r.state, { type: "TICK", now: END - min(10) });
    expect(r.state.status).toBe("EXPIRING");
    r = run(r.state, { type: "TICK", now: END + min(1) });
    expect(r.state.status).toBe("EXPIRED");
    r = run(r.state, { type: "DELAYED_BOOKING_STARTED", now: END + min(3) });
    expect(r.state.status).toBe("GRACE");
    r = run(r.state, { type: "TICK", now: END + min(14) });
    expect(r.state).toMatchObject({ status: "EXPIRED", delayedBooking: "AWAITING_OFFICER" });
    expect(r.effects).toEqual([{ type: "ADD_TO_REVISIT_LIST" }]);
    r = run(r.state, { type: "CAR_GONE" });
    expect(r.effects).toEqual([{ type: "ISSUE_NOTICE_ON_EVIDENCE" }]);
  });
});
