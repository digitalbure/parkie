import { describe, expect, it } from "vitest";
import { DAY_MS } from "../time";
import {
  NON_PAYMENT_GRACE_DAYS,
  PLAN_DEFINITIONS,
  availability,
  canCreateResource,
  canPurchaseAddOn,
  canWriteAdmin,
  computeEntitlements,
  evaluateLimit,
  hasModule,
  planChange,
  trialEndsAt,
  validateSubscription,
  MODULES,
  type Availability,
  type Module,
  type Plan,
  type Subscription,
} from ".";

const NOW = Date.parse("2026-12-10T00:00:00Z");

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  operatorId: "op1",
  plan: "starter",
  addOns: [],
  status: "active",
  ...over,
});

describe("plan matrix (design §2.2), transcribed row by row", () => {
  // [module, Starter, Professional, Enterprise/Municipal]   I = included, A = add-on, - = not offered
  const rows: [Module, string, string, string][] = [
    ["core", "I", "I", "I"],
    ["advancedEnforcement", "A", "I", "I"], // Delayed Booking & advanced enforcement policies
    ["basicPermits", "I", "I", "I"],
    ["advancedPasses", "-", "I", "I"],
    ["gatedCarPark", "-", "A", "A"],
    ["fleetAccounts", "-", "A", "I"],
    ["parkingCredit", "I", "I", "I"],
    ["advancedAnalytics", "-", "I", "I"],
    ["ussdSms", "A", "A", "I"],
    ["paperNotices", "A", "A", "I"],
    ["rfid", "-", "A", "A"],
    ["partnerApi", "-", "A", "I"],
    ["whiteLabel", "-", "-", "A"],
  ];
  const symbol: Record<string, Availability> = { I: "included", A: "addOn", "-": "unavailable" };
  const plans: Plan[] = ["starter", "professional", "enterprise"];

  it("covers every module exactly once", () => {
    expect(rows.map((r) => r[0]).sort()).toEqual([...MODULES].sort());
  });

  it.each(rows.flatMap(([m, ...cols]) => plans.map((p, i) => [m, p, cols[i] as string] as const)))(
    "%s on %s is %s",
    (module, plan, sym) => {
      expect(availability(plan, module)).toBe(symbol[sym]);
      expect(canPurchaseAddOn(plan, module)).toBe(sym === "A");
    },
  );

  it.each([
    ["starter", 1, 100, 2, "standard"],
    ["professional", 3, 500, 10, "business"],
    ["enterprise", "unlimited", "unlimited", "unlimited", "priority24x7"],
  ] as const)(
    "%s limits: %s sites / %s bays / %s officers, %s support",
    (plan, sites, bays, officers, support) => {
      expect(PLAN_DEFINITIONS[plan]).toMatchObject({ limits: { sites, bays, officers }, support });
    },
  );
});

describe("computeEntitlements", () => {
  it("Starter with nothing bought: core, permits, credit only", () => {
    const e = computeEntitlements(sub(), NOW);
    const on = MODULES.filter((m) => hasModule(e, m));
    expect(on.sort()).toEqual(["basicPermits", "core", "parkingCredit"]);
    expect(e.limits).toEqual({ sites: 1, bays: 100, officers: 2, lanes: 0 });
    expect(e.support).toBe("standard");
  });

  it("Professional includes advanced passes, enforcement and analytics but not add-ons", () => {
    const e = computeEntitlements(sub({ plan: "professional" }), NOW);
    expect(hasModule(e, "advancedPasses")).toBe(true);
    expect(hasModule(e, "advancedEnforcement")).toBe(true);
    expect(hasModule(e, "advancedAnalytics")).toBe(true);
    expect(hasModule(e, "fleetAccounts")).toBe(false);
    expect(hasModule(e, "gatedCarPark")).toBe(false);
  });

  it("Enterprise includes fleets, USSD, paper notices and the partner API", () => {
    const e = computeEntitlements(sub({ plan: "enterprise" }), NOW);
    for (const m of ["fleetAccounts", "ussdSms", "paperNotices", "partnerApi"] as const) {
      expect(hasModule(e, m)).toBe(true);
    }
    expect(hasModule(e, "whiteLabel")).toBe(false); // add-on only
    expect(e.limits).toMatchObject({
      sites: "unlimited",
      bays: "unlimited",
      officers: "unlimited",
    });
  });

  it("an add-on turns its module on", () => {
    const e = computeEntitlements(sub({ addOns: ["advancedEnforcement", "ussdSms"] }), NOW);
    expect(hasModule(e, "advancedEnforcement")).toBe(true);
    expect(hasModule(e, "ussdSms")).toBe(true);
    expect(hasModule(e, "paperNotices")).toBe(false);
  });

  it("an add-on the plan does not offer grants nothing (server-side, whatever the record says)", () => {
    const e = computeEntitlements(
      sub({ plan: "starter", addOns: ["rfid", "fleetAccounts", "whiteLabel"] }),
      NOW,
    );
    expect(hasModule(e, "rfid")).toBe(false);
    expect(hasModule(e, "fleetAccounts")).toBe(false);
    expect(hasModule(e, "whiteLabel")).toBe(false);
  });

  it("an included module cannot be switched off by listing it as an add-on", () => {
    expect(
      hasModule(computeEntitlements(sub({ plan: "professional", addOns: ["core"] }), NOW), "core"),
    ).toBe(true);
  });

  describe("boom-gate lanes (add-on per lane)", () => {
    it.each([
      [
        "Professional, 4 lanes bought",
        { plan: "professional", addOns: ["gatedCarPark"], gateLanes: 4 },
        true,
        4,
      ],
      [
        "Enterprise, 2 lanes bought",
        { plan: "enterprise", addOns: ["gatedCarPark"], gateLanes: 2 },
        true,
        2,
      ],
      [
        "Starter cannot buy it",
        { plan: "starter", addOns: ["gatedCarPark"], gateLanes: 3 },
        false,
        0,
      ],
      ["lanes listed without the add-on", { plan: "professional", gateLanes: 3 }, false, 0],
      ["add-on without lanes", { plan: "professional", addOns: ["gatedCarPark"] }, true, 0],
    ] as const)("%s -> module=%s, lanes=%d", (_n, over, enabled, lanes) => {
      const e = computeEntitlements(sub(over as Partial<Subscription>), NOW);
      expect(hasModule(e, "gatedCarPark")).toBe(enabled);
      expect(e.limits.lanes).toBe(lanes);
    });
  });
});

describe("non-payment: 14-day grace, then read-only admin; operations never stop", () => {
  const since = NOW - 1000;
  const pastDue = (now: number) =>
    computeEntitlements(sub({ plan: "professional", status: "pastDue", pastDueSince: since }), now);

  it.each([
    ["the moment payment fails", since, false],
    ["day 13", since + 13 * DAY_MS, false],
    ["exactly at the end of the grace", since + NON_PAYMENT_GRACE_DAYS * DAY_MS, false],
    ["1 ms after the grace", since + NON_PAYMENT_GRACE_DAYS * DAY_MS + 1, true],
    ["day 60", since + 60 * DAY_MS, true],
  ])("%s -> readOnly=%s", (_n, now, readOnly) => {
    const e = pastDue(now);
    expect(e.adminReadOnly).toBe(readOnly);
    expect(canWriteAdmin(e)).toBe(!readOnly);
    expect(e.billingGraceEndsAt).toBe(since + 14 * DAY_MS);
  });

  it("never switches a module off: operations, officers and gates keep working", () => {
    const paying = computeEntitlements(
      sub({ plan: "professional", addOns: ["gatedCarPark"], gateLanes: 2 }),
      NOW,
    );
    const lapsed = computeEntitlements(
      sub({
        plan: "professional",
        addOns: ["gatedCarPark"],
        gateLanes: 2,
        status: "pastDue",
        pastDueSince: since,
      }),
      since + 90 * DAY_MS,
    );
    expect(lapsed.adminReadOnly).toBe(true);
    expect(lapsed.modules).toEqual(paying.modules);
    expect(lapsed.limits).toEqual(paying.limits);
  });

  it("active and trialing subscriptions are never read-only", () => {
    for (const status of ["active", "trialing"] as const) {
      const e = computeEntitlements(sub({ status, pastDueSince: since }), since + 365 * DAY_MS);
      expect(e.adminReadOnly).toBe(false);
      expect(e.billingGraceEndsAt).toBeUndefined();
    }
  });
});

describe("trial", () => {
  it("lasts 30 days", () => {
    expect(trialEndsAt(NOW)).toBe(NOW + 30 * DAY_MS);
  });
  it("a trial is Professional: the subscription's plan decides, not the status", () => {
    const e = computeEntitlements(sub({ plan: "professional", status: "trialing" }), NOW);
    expect(e.plan).toBe("professional");
    expect(hasModule(e, "advancedAnalytics")).toBe(true);
  });
});

describe("limits (warn at 80%, block creating beyond the limit)", () => {
  it.each([
    // [limit, used, state, canCreate]
    [10, 0, "ok", true],
    [10, 7, "ok", true],
    [10, 8, "warn", true], // exactly 80%
    [10, 9, "warn", true],
    [10, 10, "limitReached", false],
    [10, 15, "limitReached", false], // over the limit is not an error: existing activity continues
    [100, 79, "ok", true],
    [100, 80, "warn", true],
    [1, 0, "ok", true],
    [1, 1, "limitReached", false],
    [0, 0, "limitReached", false],
    ["unlimited", 1_000_000, "ok", true],
  ] as const)("limit %s, used %s", (limit, used, state, canCreate) => {
    expect(evaluateLimit(limit, used)).toEqual({ state, used, limit, canCreate });
  });

  it("2 of 3 is 66%, below the 80% warning", () => {
    expect(evaluateLimit(3, 2).state).toBe("ok");
    expect(evaluateLimit(5, 4).state).toBe("warn"); // 80%
  });

  it.each([-1, 1.5, NaN])("rejects used=%s", (used) => {
    expect(() => evaluateLimit(10, used)).toThrow(RangeError);
  });

  describe("canCreateResource", () => {
    const starter = computeEntitlements(sub(), NOW);

    it.each([
      ["sites", 0, { allowed: true, warn: true }], // the first of 1 site reaches 100%
      ["sites", 1, { allowed: false, reason: "LIMIT_REACHED" }],
      ["officers", 0, { allowed: true, warn: false }],
      ["officers", 1, { allowed: true, warn: true }], // second officer reaches 100%
      ["officers", 2, { allowed: false, reason: "LIMIT_REACHED" }],
      ["bays", 78, { allowed: true, warn: false }], // 79/100
      ["bays", 79, { allowed: true, warn: true }], // 80/100
      ["bays", 100, { allowed: false, reason: "LIMIT_REACHED" }],
      ["lanes", 0, { allowed: false, reason: "LIMIT_REACHED" }], // none bought
    ] as const)("starter %s with %d used", (resource, used, expected) => {
      expect(canCreateResource(starter, resource, used)).toEqual(expected);
    });

    it("is refused for everything once the admin is read-only", () => {
      const lapsed = computeEntitlements(
        sub({ plan: "enterprise", status: "pastDue", pastDueSince: NOW - 20 * DAY_MS }),
        NOW,
      );
      expect(canCreateResource(lapsed, "officers", 0)).toEqual({
        allowed: false,
        reason: "READ_ONLY_ADMIN",
      });
    });

    it("is unlimited on Enterprise", () => {
      const ent = computeEntitlements(sub({ plan: "enterprise" }), NOW);
      expect(canCreateResource(ent, "sites", 500)).toEqual({ allowed: true, warn: false });
    });
  });
});

describe("plan changes", () => {
  const periodEnd = NOW + 20 * DAY_MS;
  it.each([
    ["starter", "professional", "upgrade", NOW, true],
    ["starter", "enterprise", "upgrade", NOW, true],
    ["professional", "enterprise", "upgrade", NOW, true],
    ["enterprise", "professional", "downgrade", periodEnd, false],
    ["professional", "starter", "downgrade", periodEnd, false],
    ["professional", "professional", "none", NOW, false],
  ] as const)(
    "%s -> %s is a %s effective at %d, prorated=%s",
    (from, to, kind, effectiveAt, prorated) => {
      expect(planChange(from, to, NOW, periodEnd)).toEqual({ kind, effectiveAt, prorated });
    },
  );
});

describe("validateSubscription", () => {
  it("accepts a consistent record", () => {
    expect(
      validateSubscription(
        sub({ plan: "professional", addOns: ["gatedCarPark", "fleetAccounts"], gateLanes: 2 }),
      ),
    ).toEqual([]);
  });

  it.each([
    ["add-on not offered on the plan", { addOns: ["rfid"] }, "ADD_ON_UNAVAILABLE"],
    [
      "add-on already included",
      { plan: "professional", addOns: ["advancedAnalytics"] },
      "ADD_ON_ALREADY_INCLUDED",
    ],
    ["lanes without the add-on", { plan: "professional", gateLanes: 2 }, "LANES_WITHOUT_ADD_ON"],
    [
      "negative lanes",
      { plan: "professional", addOns: ["gatedCarPark"], gateLanes: -1 },
      "INVALID_LANES",
    ],
    [
      "fractional lanes",
      { plan: "professional", addOns: ["gatedCarPark"], gateLanes: 1.5 },
      "INVALID_LANES",
    ],
    ["pastDue without a date", { status: "pastDue" }, "PAST_DUE_WITHOUT_DATE"],
  ] as const)("flags %s", (_n, over, code) => {
    expect(validateSubscription(sub(over as Partial<Subscription>)).map((i) => i.code)).toContain(
      code,
    );
  });
});
