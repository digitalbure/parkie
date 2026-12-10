import { describe, expect, it } from "vitest";
import { DAY_MS, MINUTE_MS } from "../time";
import { createPolicy, defaultPolicyParams } from "./defaults";
import {
  checkDelayedBookingAllowed,
  escalatedAmount,
  findOffence,
  fijiMonthOf,
  noticeDeadlines,
  reminderTimes,
} from "./schedule";
import type { EnforcementPolicy } from "./types";
import { validatePolicy } from "./validate";

const policy = (over: Partial<EnforcementPolicy> = {}): EnforcementPolicy => ({
  ...createPolicy({
    id: "pol1",
    operatorId: "op1",
    version: 1,
    effectiveFrom: 0,
    operatorType: "council",
    carGoneAction: "cancel",
  }),
  ...over,
});

describe("defaults match design §10.3", () => {
  it("council defaults", () => {
    expect(defaultPolicyParams("council")).toEqual({
      expiryReminderMinutes: [15, 5],
      expiringThresholdMinutes: 10,
      bookNowEnabled: true,
      payAfterBookingWindowMinutes: 10,
      adminFeeCents: 500, // FJ$5
      delayedBookingEnabled: true,
      delayedBookingWindowMinutes: 10,
      onDelayedBookingExpiry: "officerConfirms",
      delayedBookingsPerPlatePerMonth: 3,
      offenceCodes: [],
      paymentDueDays: 28,
      escalation: { afterDays: 28, increasePercent: 50 },
      referralAfterDays: 56,
      disputeWindowDays: 14,
      firstOffenceWarning: false,
      refundOnEarlyEnd: false,
    });
  });

  it.each([
    ["council", "officerConfirms"],
    ["private", "autoIssue"],
  ] as const)("%s operators default to %s on delayed-booking expiry", (type, expected) => {
    expect(defaultPolicyParams(type).onDelayedBookingExpiry).toBe(expected);
  });

  it("has no default for the car-gone action: the operator must choose", () => {
    expect("carGoneAction" in defaultPolicyParams("council")).toBe(false);
    for (const choice of ["issueOnEvidence", "cancel"] as const) {
      const p = createPolicy({
        id: "p",
        operatorId: "o",
        version: 1,
        effectiveFrom: 0,
        operatorType: "private",
        carGoneAction: choice,
      });
      expect(p.carGoneAction).toBe(choice);
    }
  });

  it("applies overrides but never lets them replace the explicit car-gone choice", () => {
    const p = createPolicy({
      id: "p",
      operatorId: "o",
      version: 2,
      effectiveFrom: 5,
      operatorType: "private",
      carGoneAction: "cancel",
      overrides: { adminFeeCents: 1000, delayedBookingWindowMinutes: 20 },
    });
    expect(p).toMatchObject({
      version: 2,
      effectiveFrom: 5,
      adminFeeCents: 1000,
      delayedBookingWindowMinutes: 20,
      carGoneAction: "cancel",
      onDelayedBookingExpiry: "autoIssue",
    });
  });
});

describe("validatePolicy", () => {
  it("accepts the defaults", () => {
    expect(validatePolicy(policy())).toEqual([]);
  });

  it.each<[string, Partial<EnforcementPolicy>, string]>([
    ["duplicate reminders", { expiryReminderMinutes: [5, 5] }, "expiryReminderMinutes"],
    ["zero reminder", { expiryReminderMinutes: [0] }, "expiryReminderMinutes"],
    ["fractional threshold", { expiringThresholdMinutes: 2.5 }, "expiringThresholdMinutes"],
    ["zero pay-after window", { payAfterBookingWindowMinutes: 0 }, "payAfterBookingWindowMinutes"],
    ["fractional admin fee", { adminFeeCents: 4.5 }, "adminFeeCents"],
    ["negative admin fee", { adminFeeCents: -1 }, "adminFeeCents"],
    [
      "delayed window not in the menu",
      { delayedBookingWindowMinutes: 12 as never },
      "delayedBookingWindowMinutes",
    ],
    [
      "negative monthly limit",
      { delayedBookingsPerPlatePerMonth: -1 },
      "delayedBookingsPerPlatePerMonth",
    ],
    ["zero due days", { paymentDueDays: 0 }, "paymentDueDays"],
    [
      "escalation after 0 days",
      { escalation: { afterDays: 0, increasePercent: 50 } },
      "escalation.afterDays",
    ],
    [
      "fractional escalation percent",
      { escalation: { afterDays: 28, increasePercent: 12.5 } },
      "escalation.increasePercent",
    ],
    ["referral not after escalation", { referralAfterDays: 28 }, "referralAfterDays"],
    ["referral before escalation", { referralAfterDays: 10 }, "referralAfterDays"],
    ["zero dispute window", { disputeWindowDays: 0 }, "disputeWindowDays"],
    [
      "bad waiver threshold",
      { waiverSecondApprovalAboveCents: -5 },
      "waiverSecondApprovalAboveCents",
    ],
    [
      "duplicate offence code",
      {
        offenceCodes: [
          { code: "A1", description: "x", penaltyCents: 5000 },
          { code: "A1", description: "y", penaltyCents: 6000 },
        ],
      },
      "offenceCodes[1].code",
    ],
    [
      "empty offence code",
      { offenceCodes: [{ code: " ", description: "x", penaltyCents: 1 }] },
      "offenceCodes[0].code",
    ],
    [
      "fractional penalty",
      { offenceCodes: [{ code: "A1", description: "x", penaltyCents: 10.5 }] },
      "offenceCodes[0].penaltyCents",
    ],
  ])("flags %s", (_name, over, path) => {
    expect(validatePolicy(policy(over)).map((i) => i.path)).toContain(path);
  });

  it.each([5, 10, 15, 20, 30])("accepts the %d-minute delayed-booking window", (w) => {
    expect(validatePolicy(policy({ delayedBookingWindowMinutes: w as 5 }))).toEqual([]);
  });
});

describe("noticeDeadlines (28-day due, +50% at 28, referral at 56, dispute 14)", () => {
  const issued = Date.parse("2026-12-10T00:00:00Z");
  const p = policy();

  it("computes every deadline from the issue time", () => {
    expect(noticeDeadlines(p, issued)).toEqual({
      payAfterBookingUntil: issued + 10 * MINUTE_MS,
      payBy: issued + 28 * DAY_MS,
      escalatesAt: issued + 28 * DAY_MS,
      referredAt: issued + 56 * DAY_MS,
      disputeUntil: issued + 14 * DAY_MS,
    });
  });

  it("pauses due, escalation and referral by the time spent disputed, but not the dispute window", () => {
    const paused = 5 * DAY_MS;
    expect(noticeDeadlines(p, issued, paused)).toEqual({
      payAfterBookingUntil: issued + 10 * MINUTE_MS,
      payBy: issued + 33 * DAY_MS,
      escalatesAt: issued + 33 * DAY_MS,
      referredAt: issued + 61 * DAY_MS,
      disputeUntil: issued + 14 * DAY_MS,
    });
  });

  it.each([-1, NaN])("rejects pausedMs %s", (bad) => {
    expect(() => noticeDeadlines(p, issued, bad)).toThrow(RangeError);
  });
});

describe("escalatedAmount", () => {
  it.each([
    [10_000, 15_000],
    [5_001, 7_502], // 2500.5 rounds up
    [0, 0],
  ])("%d -> %d", (base, expected) => {
    expect(escalatedAmount(base, policy())).toBe(expected);
  });
  it("follows the configured percentage", () => {
    const p = policy({ escalation: { afterDays: 28, increasePercent: 20 } });
    expect(escalatedAmount(10_000, p)).toBe(12_000);
  });
});

describe("findOffence", () => {
  const p = policy({
    offenceCodes: [{ code: "OV1", description: "Overstay", penaltyCents: 5000 }],
  });
  it("finds by code", () => {
    expect(findOffence(p, "OV1")?.penaltyCents).toBe(5000);
    expect(findOffence(p, "ZZ")).toBeUndefined();
  });
});

describe("delayed bookings per plate per month (3, then Book Now only)", () => {
  it.each([
    [0, true],
    [2, true],
    [3, false],
    [4, false],
  ])("%d already used -> allowed=%s", (used, allowed) => {
    const r = checkDelayedBookingAllowed(policy(), used);
    expect(r.ok).toBe(allowed);
    if (!r.ok) expect(r.reason).toBe("MONTHLY_LIMIT_REACHED");
  });

  it("is refused outright when the operator disables delayed booking", () => {
    expect(checkDelayedBookingAllowed(policy({ delayedBookingEnabled: false }), 0)).toEqual({
      ok: false,
      reason: "DISABLED",
    });
  });

  it("a limit of 0 means Book Now only", () => {
    expect(checkDelayedBookingAllowed(policy({ delayedBookingsPerPlatePerMonth: 0 }), 0)).toEqual({
      ok: false,
      reason: "MONTHLY_LIMIT_REACHED",
    });
  });

  it("buckets months by Fiji local time", () => {
    expect(fijiMonthOf(Date.parse("2026-11-30T11:59:00Z"))).toBe("2026-11");
    expect(fijiMonthOf(Date.parse("2026-11-30T12:00:00Z"))).toBe("2026-12"); // already 1 Dec in Fiji
  });
});

describe("reminderTimes", () => {
  const end = Date.parse("2026-12-10T10:00:00Z");
  it("returns 15 and 5 minutes before the end, earliest first", () => {
    expect(reminderTimes(policy(), end)).toEqual([end - 15 * MINUTE_MS, end - 5 * MINUTE_MS]);
  });
  it("sorts custom reminders and handles none", () => {
    expect(reminderTimes(policy({ expiryReminderMinutes: [5, 30] }), end)).toEqual([
      end - 30 * MINUTE_MS,
      end - 5 * MINUTE_MS,
    ]);
    expect(reminderTimes(policy({ expiryReminderMinutes: [] }), end)).toEqual([]);
  });
});
