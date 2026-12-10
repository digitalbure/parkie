import { beforeEach, describe, expect, it } from "vitest";
import { createCheckout, MAX_DURATION_MINUTES } from "./checkout";
import { confirmPayment, sessionJobs } from "./confirm";
import type {
  CheckoutPorts,
  ConfirmOutcome,
  ConfirmPorts,
  PaymentRecord,
  ScheduledJob,
  SessionRecord,
} from "./types";
import { computeEntitlements } from "../domain/entitlements";
import { createPolicy } from "../domain/policy";
import type { RateTable } from "../domain/pricing";
import { MINUTE_MS } from "../domain/time";

const T0 = Date.parse("2026-12-10T09:00:00+12:00");
const HOUR = 60;

const rateTable = (over: Partial<RateTable> = {}): RateTable => ({
  id: "rt1",
  operatorId: "opA",
  version: 1,
  effectiveFrom: 0,
  billing: { mode: "perUnit", unitMinutes: 60 },
  bands: [{ startMinute: 0, endMinute: 1440, rateCents: 150 }],
  freeMinutes: 0,
  maxStayMinutes: 600,
  ...over,
});

const policy = (version = 1, effectiveFrom = 0) => ({
  ...createPolicy({
    id: "pol",
    operatorId: "opA",
    version,
    effectiveFrom,
    operatorType: "council",
    carGoneAction: "cancel",
  }),
});

const entitlements = (core = true) => {
  const e = computeEntitlements(
    { operatorId: "opA", plan: "starter", addOns: [], status: "active" },
    T0,
  );
  return { ...e, modules: { ...e.modules, core } };
};

function makeWorld() {
  const w = {
    time: T0,
    payments: new Map<string, PaymentRecord>(),
    sessions: new Map<string, SessionRecord>(),
    jobs: [] as ScheduledJob[],
    providerCalls: 0,
    zones: new Map([["z1", { id: "z1", operatorId: "opA", published: true, rateTableId: "rt1" }]]),
    tables: [rateTable()],
    policies: [policy()],
    entitlements: entitlements() as ReturnType<typeof entitlements> | undefined,
    owners: new Map<string, string>(),
    scheduleFails: false,
    providerFailsOnce: false,
    beforeReview: undefined as (() => void) | undefined,
  };
  const checkout: CheckoutPorts = {
    now: () => w.time,
    provider: {
      name: "sandbox",
      async createCheckout(order) {
        w.providerCalls++;
        if (w.providerFailsOnce) {
          w.providerFailsOnce = false;
          throw new Error("provider down");
        }
        return { providerRef: `prov-${order.orderId}`, url: "https://sandbox.test/pay" };
      },
    },
    catalog: {
      async getZone(id) {
        return w.zones.get(id);
      },
      async getEntitlements() {
        return w.entitlements;
      },
      async getRateTableVersions() {
        return w.tables;
      },
      async getVehicleOwner(plate) {
        return w.owners.get(plate) ?? null;
      },
    },
    sessions: {
      async findOpen(op, zone, plate) {
        return [...w.sessions.values()].find(
          (s) =>
            s.operatorId === op &&
            s.zoneId === zone &&
            s.plate === plate &&
            (s.status === "ACTIVE" || s.status === "EXPIRING"),
        );
      },
    },
    payments: {
      async get(id) {
        return w.payments.get(id);
      },
      async createPending(pay) {
        if (w.payments.has(pay.orderId)) return false;
        w.payments.set(pay.orderId, pay);
        return true;
      },
      async setCheckout(id, c) {
        const p = w.payments.get(id);
        if (p) w.payments.set(id, { ...p, providerRef: c.providerRef, checkoutUrl: c.url });
      },
    },
  };
  const confirm: ConfirmPorts = {
    now: () => w.time,
    catalog: {
      async getPolicyVersions() {
        return w.policies;
      },
      async getVehicleOwner(plate) {
        return w.owners.get(plate) ?? null;
      },
    },
    payments: {
      async get(id) {
        return w.payments.get(id);
      },
      async markFailed(id, providerRef) {
        const p = w.payments.get(id);
        if (p) w.payments.set(id, { ...p, status: "FAILED", providerRef });
      },
      async markReview(id, providerRef, reason) {
        const p = w.payments.get(id);
        if (w.beforeReview) w.beforeReview();
        const cur = w.payments.get(id);
        if (!p || !cur || (cur.status !== "PENDING" && cur.status !== "FAILED")) return false;
        w.payments.set(id, { ...cur, status: "REVIEW", providerRef, reviewReason: reason });
        return true;
      },
      async confirmAndStart(id, c, session): Promise<ConfirmOutcome> {
        const p = w.payments.get(id);
        if (!p) return { kind: "NOT_FOUND" };
        if (p.status === "CONFIRMED") {
          return { kind: "ALREADY_CONFIRMED", payment: p, session: w.sessions.get(id)! };
        }
        if (p.status !== "PENDING" && p.status !== "FAILED")
          return { kind: "BAD_STATE", status: p.status };
        const next: PaymentRecord = {
          ...p,
          status: "CONFIRMED",
          providerRef: c.providerRef,
          feesCents: c.feesCents,
          confirmedAt: c.confirmedAt,
          sessionId: session.id,
        };
        w.payments.set(id, next);
        w.sessions.set(session.id, session);
        return { kind: "STARTED", payment: next, session };
      },
    },
    scheduler: {
      async schedule(jobs) {
        if (w.scheduleFails) throw new Error("tasks down");
        for (const j of jobs) {
          if (
            !w.jobs.some((x) => x.sessionId === j.sessionId && x.kind === j.kind && x.at === j.at)
          )
            w.jobs.push(j);
        }
      },
    },
  };
  return { w, checkout, confirm };
}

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
