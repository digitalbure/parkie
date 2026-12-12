import { beforeEach, describe, expect, it } from "vitest";
import { createCheckout, MAX_DURATION_MINUTES } from "./checkout";
import { confirmPayment, sessionJobs } from "./confirm";
import { HOUR, T0, entitlements, makeWorld, policy, rateTable } from "./test-support";
import type { SessionRecord } from "./types";
import { MINUTE_MS } from "../domain/time";
import type { IdentityStatus } from "../registration/types";
const driver = { uid: "driver1" };
const order = (over: Record<string, unknown> = {}) => ({
  orderId: "order-0001",
  plate: "lt 1234",
  zoneId: "z1",
  durationMinutes: 2 * HOUR,
  ...over,
});

describe("createCheckout", () => {
  let world: ReturnType<typeof makeWorld>;
  beforeEach(() => {
    world = makeWorld();
  });

  it("prices on the server, records a PENDING payment and asks the provider for a checkout", async () => {
    const r = await createCheckout(world.checkout, driver, order());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payment).toMatchObject({
      orderId: "order-0001",
      operatorId: "opA",
      status: "PENDING",
      amountCents: 300, // 2 started hours at FJ$1.50
      ownerUserId: "driver1",
      plate: "LT1234",
      plateDisplay: "lt 1234",
      zoneId: "z1",
      vehicleClass: "car",
      durationMinutes: 120,
      rateTableId: "rt1",
      rateTableVersion: 1,
      createdAt: T0,
      providerRef: "prov-order-0001",
    });
    expect(r.checkout.url).toBeDefined();
    expect(world.w.payments.get("order-0001")?.providerRef).toBe("prov-order-0001");
  });

  it("a retry after the provider call failed re-initiates the checkout and stores it", async () => {
    world.w.providerFailsOnce = true;
    await expect(createCheckout(world.checkout, driver, order())).rejects.toThrow("provider down");
    expect(world.w.payments.get("order-0001")?.providerRef).toBeUndefined();
    const again = await createCheckout(world.checkout, driver, order());
    expect(again).toMatchObject({
      ok: true,
      checkout: { providerRef: "prov-order-0001", url: "https://sandbox.test/pay" },
    });
    expect(world.w.providerCalls).toBe(2);
    expect(world.w.payments.get("order-0001")).toMatchObject({
      providerRef: "prov-order-0001",
      checkoutUrl: "https://sandbox.test/pay",
    });
    // once stored, further retries return the same checkout without calling the provider
    const third = await createCheckout(world.checkout, driver, order());
    expect(third).toMatchObject({ ok: true, checkout: { url: "https://sandbox.test/pay" } });
    expect(world.w.providerCalls).toBe(2);
  });

  it("a retried request (same driver, same order) returns the same order without a second provider call", async () => {
    await createCheckout(world.checkout, driver, order());
    const again = await createCheckout(world.checkout, driver, order());
    expect(again.ok).toBe(true);
    expect(world.w.providerCalls).toBe(1);
    expect(world.w.payments.size).toBe(1);
  });

  it.each([
    ["another driver", { uid: "driver2" }, order()],
    ["a different plate", driver, order({ plate: "XX0000" })],
    ["a different duration", driver, order({ durationMinutes: 30 })],
    ["a different zone", driver, order({ zoneId: "z2" })],
  ])("an orderId reused by %s is rejected", async (_n, caller, input) => {
    await createCheckout(world.checkout, driver, order());
    expect(await createCheckout(world.checkout, caller, input)).toMatchObject({
      ok: false,
      error: { reason: "ORDER_ID_IN_USE" },
    });
  });

  it.each([
    ["no sign-in", { uid: "" }, order(), "SIGN_IN_REQUIRED"],
    ["a bad orderId", driver, order({ orderId: "x" }), "INVALID_ORDER_ID"],
    ["an invalid plate", driver, order({ plate: "!" }), "INVALID_PLATE"],
    ["an unknown vehicle class", driver, order({ vehicleClass: "tank" }), "UNKNOWN_VEHICLE_CLASS"],
    ["zero minutes", driver, order({ durationMinutes: 0 }), "INVALID_DURATION"],
    ["fractional minutes", driver, order({ durationMinutes: 1.5 }), "INVALID_DURATION"],
    [
      "too long a stay",
      driver,
      order({ durationMinutes: MAX_DURATION_MINUTES + 1 }),
      "INVALID_DURATION",
    ],
    [
      "beyond the rate table's max stay",
      driver,
      order({ durationMinutes: 601 }),
      "MAX_STAY_EXCEEDED",
    ],
    ["an unknown zone", driver, order({ zoneId: "nope" }), "ZONE_NOT_FOUND"],
  ])("rejects %s", async (_n, caller, input, reason) => {
    expect(await createCheckout(world.checkout, caller, input as never)).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(world.w.payments.size).toBe(0);
    expect(world.w.providerCalls).toBe(0);
  });

  it("refuses an unpublished zone", async () => {
    world.w.zones.set("z1", { id: "z1", operatorId: "opA", published: false, rateTableId: "rt1" });
    expect(await createCheckout(world.checkout, driver, order())).toMatchObject({
      error: { reason: "ZONE_NOT_FOUND" },
    });
  });

  it("refuses when the operator's core module is off or entitlements are missing (fails closed)", async () => {
    world.w.entitlements = entitlements(false);
    expect(await createCheckout(world.checkout, driver, order())).toMatchObject({
      error: { reason: "OPERATOR_NOT_AVAILABLE" },
    });
    world.w.entitlements = undefined;
    expect(await createCheckout(world.checkout, driver, order())).toMatchObject({
      error: { reason: "OPERATOR_NOT_AVAILABLE" },
    });
  });

  it("billing state never blocks payments: an operator past its grace period can still take them", async () => {
    world.w.entitlements = { ...entitlements(), adminReadOnly: true };
    expect((await createCheckout(world.checkout, driver, order())).ok).toBe(true);
  });

  it("refuses when no rate table is in force yet, and uses the version in force", async () => {
    world.w.tables = [rateTable({ effectiveFrom: T0 + 1 })];
    expect(await createCheckout(world.checkout, driver, order())).toMatchObject({
      error: { reason: "NO_RATE_TABLE" },
    });
    world.w.tables = [
      rateTable({ version: 1 }),
      rateTable({
        version: 2,
        effectiveFrom: T0,
        bands: [{ startMinute: 0, endMinute: 1440, rateCents: 200 }],
      }),
    ];
    const r = await createCheckout(world.checkout, driver, order());
    expect(r).toMatchObject({ ok: true, payment: { amountCents: 400, rateTableVersion: 2 } });
  });

  it("refuses a free stay (nothing to pay)", async () => {
    world.w.tables = [rateTable({ freeMinutes: 30 })];
    expect(
      await createCheckout(world.checkout, driver, order({ durationMinutes: 20 })),
    ).toMatchObject({
      error: { reason: "NOTHING_TO_PAY" },
    });
  });

  it("refuses a second session for a plate that already has one open here", async () => {
    world.w.sessions.set("s1", {
      id: "s1",
      operatorId: "opA",
      zoneId: "z1",
      plate: "LT1234",
      status: "EXPIRING",
    } as SessionRecord);
    expect(await createCheckout(world.checkout, driver, order())).toMatchObject({
      error: { reason: "SESSION_ALREADY_ACTIVE" },
    });
  });

  it("applies vehicle class overrides", async () => {
    world.w.tables = [
      rateTable({
        classOverrides: { van: { bands: [{ startMinute: 0, endMinute: 1440, rateCents: 400 }] } },
      }),
    ];
    expect(
      await createCheckout(world.checkout, driver, order({ vehicleClass: "van" })),
    ).toMatchObject({
      payment: { amountCents: 800, vehicleClass: "van" },
    });
  });
});

describe("confirmPayment", () => {
  let world: ReturnType<typeof makeWorld>;
  const cb = (over: Record<string, unknown> = {}) => ({
    orderId: "order-0001",
    providerRef: "prov-1",
    outcome: "SUCCESS" as const,
    amountCents: 300,
    feesCents: 9,
    ...over,
  });
  beforeEach(async () => {
    world = makeWorld();
    await createCheckout(world.checkout, driver, order());
    world.w.time = T0 + 90_000; // the callback arrives 90 s later
  });

  it("starts an ACTIVE session at the confirmation time for the quoted duration, and schedules its jobs", async () => {
    world.w.owners.set("LT1234", "owner9");
    const r = await confirmPayment(world.confirm, cb());
    expect(r).toEqual({ ok: true, outcome: "STARTED", sessionId: "order-0001" });
    const s = world.w.sessions.get("order-0001")!;
    expect(s).toMatchObject({
      status: "ACTIVE",
      startAt: T0 + 90_000,
      endAt: T0 + 90_000 + 120 * MINUTE_MS,
      amountCents: 300,
      plate: "LT1234",
      ownerUserId: "owner9",
      payerUid: "driver1",
      policyVersion: 1,
      rateTableVersion: 1,
      paymentIds: ["order-0001"],
      delayedBooking: "NONE",
    });
    expect(world.w.payments.get("order-0001")).toMatchObject({
      status: "CONFIRMED",
      feesCents: 9,
      sessionId: "order-0001",
      confirmedAt: T0 + 90_000,
    });
    const end = s.endAt;
    expect(world.w.jobs.map((j) => [j.kind, j.at]).sort()).toEqual(
      [
        ["REMINDER", end - 15 * MINUTE_MS],
        ["REMINDER", end - 5 * MINUTE_MS],
        ["EXPIRING_TICK", end - 10 * MINUTE_MS + 1000],
        ["EXPIRE_TICK", end + 1000],
      ].sort(),
    );
  });

  it("an unregistered plate has no owner", async () => {
    await confirmPayment(world.confirm, cb());
    expect(world.w.sessions.get("order-0001")?.ownerUserId).toBeNull();
  });

  it("is idempotent: a replayed callback never creates a second session or moves the times", async () => {
    await confirmPayment(world.confirm, cb());
    const first = world.w.sessions.get("order-0001")!;
    world.w.time += 5 * MINUTE_MS;
    const again = await confirmPayment(world.confirm, cb());
    expect(again).toEqual({ ok: true, outcome: "ALREADY_CONFIRMED", sessionId: "order-0001" });
    expect(world.w.sessions.size).toBe(1);
    expect(world.w.sessions.get("order-0001")).toEqual(first);
    expect(world.w.jobs).toHaveLength(4);
  });

  it("a replay re-attempts scheduling when the first attempt failed after the session was written", async () => {
    world.w.scheduleFails = true;
    await expect(confirmPayment(world.confirm, cb())).rejects.toThrow("tasks down");
    expect(world.w.sessions.size).toBe(1);
    world.w.scheduleFails = false;
    expect((await confirmPayment(world.confirm, cb())).ok).toBe(true);
    expect(world.w.jobs).toHaveLength(4);
  });

  it("a different amount from the provider holds the payment for review and starts nothing", async () => {
    const r = await confirmPayment(world.confirm, cb({ amountCents: 299 }));
    expect(r).toEqual({ ok: true, outcome: "REVIEW" });
    expect(world.w.sessions.size).toBe(0);
    expect(world.w.payments.get("order-0001")).toMatchObject({
      status: "REVIEW",
      reviewReason: "AMOUNT_MISMATCH: quoted 300, provider 299",
    });
    // and a later correct-amount callback does not quietly start it
    expect(await confirmPayment(world.confirm, cb())).toEqual({ ok: true, outcome: "REVIEW" });
    expect(world.w.sessions.size).toBe(0);
  });

  it("a mismatch callback that loses a race to a confirming callback leaves the payment CONFIRMED", async () => {
    world.w.beforeReview = () => {
      world.w.beforeReview = undefined;
      const p = world.w.payments.get("order-0001")!;
      world.w.payments.set("order-0001", { ...p, status: "CONFIRMED", sessionId: "order-0001" });
    };
    const r = await confirmPayment(world.confirm, cb({ amountCents: 299 }));
    expect(r).toEqual({ ok: true, outcome: "ALREADY_CONFIRMED", sessionId: "order-0001" });
    expect(world.w.payments.get("order-0001")?.status).toBe("CONFIRMED");
  });

  it("a replay after a policy change schedules with the policy version stored on the session", async () => {
    await confirmPayment(world.confirm, cb());
    const first = world.w.jobs.map((j) => ({ ...j }));
    world.w.jobs.length = 0;
    world.w.time += MINUTE_MS;
    world.w.policies = [
      policy(1, 0),
      { ...policy(2, world.w.time - 1), expiryReminderMinutes: [30], expiringThresholdMinutes: 20 },
    ];
    await confirmPayment(world.confirm, cb());
    expect(world.w.sessions.get("order-0001")?.policyVersion).toBe(1);
    expect(world.w.jobs.map((j) => ({ ...j }))).toEqual(first);
  });

  it("a failed payment is recorded and starts nothing; a late success still starts the session", async () => {
    expect(await confirmPayment(world.confirm, cb({ outcome: "FAILED" }))).toEqual({
      ok: true,
      outcome: "FAILED",
    });
    expect(world.w.payments.get("order-0001")?.status).toBe("FAILED");
    expect(world.w.sessions.size).toBe(0);
    expect((await confirmPayment(world.confirm, cb())).ok).toBe(true);
    expect(world.w.sessions.size).toBe(1);
  });

  it("a failure callback never undoes a confirmed payment", async () => {
    await confirmPayment(world.confirm, cb());
    await confirmPayment(world.confirm, cb({ outcome: "FAILED" }));
    expect(world.w.payments.get("order-0001")?.status).toBe("CONFIRMED");
  });

  it("an unknown order is rejected", async () => {
    expect(await confirmPayment(world.confirm, cb({ orderId: "ghost" }))).toMatchObject({
      error: { reason: "ORDER_NOT_FOUND" },
    });
  });

  it("stores the policy version in force at confirmation", async () => {
    world.w.policies = [policy(1), policy(2, T0 + 60_000)];
    await confirmPayment(world.confirm, cb());
    expect(world.w.sessions.get("order-0001")?.policyVersion).toBe(2);
  });

  it("with no policy in force it errors (so the provider retries) and starts nothing", async () => {
    world.w.policies = [];
    expect(await confirmPayment(world.confirm, cb())).toMatchObject({
      ok: false,
      error: { reason: "NO_POLICY" },
    });
    expect(world.w.sessions.size).toBe(0);
  });
});

describe("sessionJobs", () => {
  const p = policy();
  const session = { id: "s", endAt: T0 + 20 * MINUTE_MS };
  it("skips jobs whose time has already passed", () => {
    // 20 min stay, reminders at 15 and 5 before the end, expiring tick at 10 before.
    expect(
      sessionJobs(session, p, T0 + 8 * MINUTE_MS)
        .map((j) => j.kind)
        .sort(),
    ).toEqual(["EXPIRE_TICK", "EXPIRING_TICK", "REMINDER"].sort());
    expect(sessionJobs(session, p, T0 + 19 * MINUTE_MS).map((j) => j.kind)).toEqual([
      "EXPIRE_TICK",
    ]);
    expect(sessionJobs(session, p, T0 + 21 * MINUTE_MS)).toEqual([]);
  });
});

describe("createCheckout identity gate (design §4.1 step 8)", () => {
  const gated = (on: boolean, status: IdentityStatus | undefined, paid: number) => {
    const world = makeWorld();
    world.checkout.identity = {
      getSettings: async () => ({ requireIdentityForSecondSession: on }),
      getIdentityStatus: async () => status,
      countPaidSessions: async () => paid,
    };
    return world;
  };
  it("is off by default: a driver with no identity can start another session", async () => {
    const w = gated(false, undefined, 4);
    expect((await createCheckout(w.checkout, driver, order())).ok).toBe(true);
  });
  it("when on, the first session is free of the check", async () => {
    const w = gated(true, undefined, 0);
    expect((await createCheckout(w.checkout, driver, order())).ok).toBe(true);
  });
  it("when on, a second session needs a verified identity and creates nothing otherwise", async () => {
    const w = gated(true, "PENDING", 1);
    const r = await createCheckout(w.checkout, driver, order());
    expect(r).toMatchObject({
      ok: false,
      error: { code: "FAILED_PRECONDITION", reason: "IDENTITY_REQUIRED" },
    });
    expect(w.w.payments.size).toBe(0);
    expect(w.w.providerCalls).toBe(0);
  });
  it("when on, a verified driver goes through", async () => {
    const w = gated(true, "VERIFIED", 7);
    expect((await createCheckout(w.checkout, driver, order())).ok).toBe(true);
  });
});

describe("confirmPayment identity gate (design §4.1 step 8)", () => {
  const confirmGate = (on: boolean, status: IdentityStatus | undefined) => {
    const world = makeWorld();
    world.confirm.identity = {
      getSettings: async () => ({ requireIdentityForSecondSession: on }),
      getIdentityStatus: async () => status,
    };
    return world;
  };
  /** Two checkouts made before either payment is confirmed: the race the checkout check cannot see. */
  const twoOrders = async (world: ReturnType<typeof makeWorld>) => {
    await createCheckout(world.checkout, driver, order({ orderId: "order-0001", plate: "AA1111" }));
    await createCheckout(world.checkout, driver, order({ orderId: "order-0002", plate: "BB2222" }));
  };
  const callback = (orderId: string) => ({
    orderId,
    providerRef: `prov-${orderId}`,
    outcome: "SUCCESS" as const,
    amountCents: 300,
    feesCents: 9,
  });

  it("holds the second concurrent session of an unverified driver for review, with no session", async () => {
    const world = confirmGate(true, "UNVERIFIED");
    await twoOrders(world);
    const a = await confirmPayment(world.confirm, callback("order-0001"));
    const b = await confirmPayment(world.confirm, callback("order-0002"));
    expect(a).toMatchObject({ ok: true, outcome: "STARTED" });
    expect(b).toMatchObject({ ok: true, outcome: "REVIEW" });
    expect(world.w.sessions.has("order-0002")).toBe(false);
    expect(world.w.payments.get("order-0002")).toMatchObject({ status: "REVIEW" });
    expect(world.w.payments.get("order-0002")!.reviewReason).toContain("IDENTITY_REQUIRED");
  });
  it("a replay of the held callback stays held", async () => {
    const world = confirmGate(true, undefined);
    await twoOrders(world);
    await confirmPayment(world.confirm, callback("order-0001"));
    await confirmPayment(world.confirm, callback("order-0002"));
    const again = await confirmPayment(world.confirm, callback("order-0002"));
    expect(again).toMatchObject({ ok: true, outcome: "REVIEW" });
    expect(world.w.sessions.size).toBe(1);
  });
  it("starts both sessions for a verified driver, and when the gate is off", async () => {
    for (const world of [confirmGate(true, "VERIFIED"), confirmGate(false, undefined)]) {
      await twoOrders(world);
      const a = await confirmPayment(world.confirm, callback("order-0001"));
      const b = await confirmPayment(world.confirm, callback("order-0002"));
      expect([a, b]).toEqual([
        expect.objectContaining({ outcome: "STARTED" }),
        expect.objectContaining({ outcome: "STARTED" }),
      ]);
    }
  });
});
