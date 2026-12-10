import { beforeEach, describe, expect, it } from "vitest";
import { createCheckout } from "./checkout";
import { confirmPayment } from "./confirm";
import { endSessionEarly } from "./end-early";
import { createExtensionCheckout } from "./extend";
import { HOUR, T0, makeWorld, policy, rateTable } from "./test-support";
import { MINUTE_MS } from "../domain/time";

const driver = { uid: "driver1" };
const other = { uid: "driver2" };
const START = T0 + 90_000; // the first payment is confirmed 90 s after checkout

type World = ReturnType<typeof makeWorld>;

async function startSession(world: World, durationMinutes = 2 * HOUR, amountCents = 300) {
  await createCheckout(world.checkout, driver, {
    orderId: "order-0001",
    plate: "lt 1234",
    zoneId: "z1",
    durationMinutes,
  });
  world.w.time = START;
  await confirmPayment(world.confirm, {
    orderId: "order-0001",
    providerRef: "prov-1",
    outcome: "SUCCESS",
    amountCents,
  });
}

const extendInput = (over: Record<string, unknown> = {}) => ({
  orderId: "order-0002",
  sessionId: "order-0001",
  durationMinutes: HOUR,
  ...over,
});

async function extend(world: World, minutes = HOUR, amountCents = 150, orderId = "order-0002") {
  const r = await createExtensionCheckout(
    world.checkout,
    driver,
    extendInput({ orderId, durationMinutes: minutes }),
  );
  expect(r.ok).toBe(true);
  return confirmPayment(world.confirm, {
    orderId,
    providerRef: `prov-${orderId}`,
    outcome: "SUCCESS",
    amountCents,
  });
}

describe("createExtensionCheckout", () => {
  let world: World;
  beforeEach(async () => {
    world = makeWorld();
    await startSession(world);
  });

  it("prices the added time as its own stay and records an EXTEND payment against the session", async () => {
    const r = await createExtensionCheckout(world.checkout, driver, extendInput());
    expect(r).toMatchObject({ ok: true, payment: { amountCents: 150, kind: "EXTEND" } });
    expect(world.w.payments.get("order-0002")).toMatchObject({
      status: "PENDING",
      kind: "EXTEND",
      targetSessionId: "order-0001",
      plate: "LT1234",
      durationMinutes: 60,
    });
    // nothing moves until the payment is confirmed
    expect(world.w.sessions.get("order-0001")?.endAt).toBe(START + 120 * MINUTE_MS);
  });

  it("gives no second free period or minimum charge to the added time", async () => {
    world.w.tables = [rateTable({ freeMinutes: 30, minStayMinutes: 120 })];
    const r = await createExtensionCheckout(world.checkout, driver, extendInput());
    expect(r).toMatchObject({ ok: true, payment: { amountCents: 150 } });
  });

  it("holds the whole stay to the maximum stay", async () => {
    // 2 h already paid, maximum 10 h: 8 h more is fine, 9 h is not
    expect(
      (
        await createExtensionCheckout(
          world.checkout,
          driver,
          extendInput({ durationMinutes: 8 * HOUR }),
        )
      ).ok,
    ).toBe(true);
    expect(
      await createExtensionCheckout(
        world.checkout,
        driver,
        extendInput({ orderId: "order-0003", durationMinutes: 9 * HOUR }),
      ),
    ).toMatchObject({ ok: false, error: { reason: "MAX_STAY_EXCEEDED" } });
  });

  it.each([
    ["an unknown session", { sessionId: "nope" }, "SESSION_NOT_FOUND"],
    ["a bad duration", { durationMinutes: 0 }, "INVALID_DURATION"],
    ["a bad order id", { orderId: "x" }, "INVALID_ORDER_ID"],
  ])("rejects %s", async (_n, over, reason) => {
    expect(await createExtensionCheckout(world.checkout, driver, extendInput(over))).toMatchObject({
      ok: false,
      error: { reason },
    });
  });

  it("rejects a session that has ended, expired or run past its end", async () => {
    for (const status of ["EXPIRED", "ENDED"] as const) {
      const s = world.w.sessions.get("order-0001")!;
      world.w.sessions.set("order-0001", { ...s, status });
      expect(await createExtensionCheckout(world.checkout, driver, extendInput())).toMatchObject({
        ok: false,
        error: { reason: "SESSION_NOT_EXTENDABLE" },
      });
      world.w.sessions.set("order-0001", s);
    }
    world.w.time = START + 121 * MINUTE_MS; // status not ticked yet, but the time has passed
    expect(await createExtensionCheckout(world.checkout, driver, extendInput())).toMatchObject({
      ok: false,
      error: { reason: "SESSION_NOT_EXTENDABLE" },
    });
  });

  it("a signed-out caller is refused and an operator without the core module is not payable", async () => {
    expect(await createExtensionCheckout(world.checkout, { uid: "" }, extendInput())).toMatchObject(
      {
        ok: false,
        error: { code: "UNAUTHENTICATED" },
      },
    );
    world.w.entitlements = undefined;
    expect(await createExtensionCheckout(world.checkout, driver, extendInput())).toMatchObject({
      ok: false,
      error: { reason: "OPERATOR_NOT_AVAILABLE" },
    });
  });

  it("is idempotent on the order id and refuses an order id used for something else", async () => {
    await createExtensionCheckout(world.checkout, driver, extendInput());
    const calls = world.w.providerCalls;
    const again = await createExtensionCheckout(world.checkout, driver, extendInput());
    expect(again.ok).toBe(true);
    expect(world.w.providerCalls).toBe(calls);
    for (const [who, over] of [
      [other, {}],
      [driver, { durationMinutes: 30 }],
      [driver, { sessionId: "another" }],
    ] as const) {
      expect(await createExtensionCheckout(world.checkout, who, extendInput(over))).toMatchObject({
        ok: false,
        error: { reason: "ORDER_ID_IN_USE" },
      });
    }
  });
});

describe("confirming an extension", () => {
  let world: World;
  beforeEach(async () => {
    world = makeWorld();
    await startSession(world);
  });

  it("moves the end of the same session on from where the paid time ended, and adds the payment", async () => {
    world.w.time = START + 30 * MINUTE_MS;
    const r = await extend(world);
    expect(r).toEqual({ ok: true, outcome: "EXTENDED", sessionId: "order-0001" });
    const s = world.w.sessions.get("order-0001")!;
    expect(world.w.sessions.size).toBe(1);
    expect(s).toMatchObject({
      status: "ACTIVE",
      startAt: START,
      endAt: START + 180 * MINUTE_MS,
      amountCents: 450,
      paymentIds: ["order-0001", "order-0002"],
    });
    expect(world.w.payments.get("order-0002")).toMatchObject({
      status: "CONFIRMED",
      sessionId: "order-0001",
    });
  });

  it("schedules jobs for the new end, tagged with it", async () => {
    world.w.time = START + 30 * MINUTE_MS;
    await extend(world);
    const newEnd = START + 180 * MINUTE_MS;
    const forNew = world.w.jobs.filter((j) => j.endAt === newEnd);
    expect(forNew.map((j) => j.kind).sort()).toEqual(
      ["EXPIRE_TICK", "EXPIRING_TICK", "REMINDER", "REMINDER"].sort(),
    );
    expect(forNew.find((j) => j.kind === "EXPIRE_TICK")?.at).toBe(newEnd + 1000);
  });

  it("an EXPIRING session goes back to ACTIVE", async () => {
    world.w.time = START + 115 * MINUTE_MS;
    const s = world.w.sessions.get("order-0001")!;
    world.w.sessions.set("order-0001", { ...s, status: "EXPIRING" });
    expect((await extend(world)).ok).toBe(true);
    expect(world.w.sessions.get("order-0001")?.status).toBe("ACTIVE");
  });

  it("a replayed callback never extends twice", async () => {
    world.w.time = START + 30 * MINUTE_MS;
    await extend(world);
    const before = { ...world.w.sessions.get("order-0001")! };
    const again = await confirmPayment(world.confirm, {
      orderId: "order-0002",
      providerRef: "prov-order-0002",
      outcome: "SUCCESS",
      amountCents: 150,
    });
    expect(again).toEqual({ ok: true, outcome: "ALREADY_CONFIRMED", sessionId: "order-0001" });
    expect(world.w.sessions.get("order-0001")).toEqual(before);
  });

  it("a payment for a session that ran out meanwhile is held for review and changes nothing", async () => {
    await createExtensionCheckout(world.checkout, driver, extendInput());
    world.w.time = START + 121 * MINUTE_MS;
    const before = { ...world.w.sessions.get("order-0001")! };
    const r = await confirmPayment(world.confirm, {
      orderId: "order-0002",
      providerRef: "p2",
      outcome: "SUCCESS",
      amountCents: 150,
    });
    expect(r).toEqual({ ok: true, outcome: "REVIEW" });
    expect(world.w.payments.get("order-0002")).toMatchObject({
      status: "REVIEW",
      reviewReason: "SESSION_NOT_EXTENDABLE: SESSION_ENDED",
    });
    expect(world.w.sessions.get("order-0001")).toEqual(before);
  });

  it("an extension priced from an end the session has since moved past is held for review", async () => {
    // two checkouts are open before either is paid: both are priced from the same end
    await createExtensionCheckout(world.checkout, driver, extendInput({ orderId: "order-0002" }));
    await createExtensionCheckout(world.checkout, driver, extendInput({ orderId: "order-0003" }));
    const pay = (orderId: string) =>
      confirmPayment(world.confirm, {
        orderId,
        providerRef: `p-${orderId}`,
        outcome: "SUCCESS",
        amountCents: 150,
      });
    expect(await pay("order-0002")).toMatchObject({ ok: true, outcome: "EXTENDED" });
    const afterFirst = { ...world.w.sessions.get("order-0001")! };
    expect(await pay("order-0003")).toEqual({ ok: true, outcome: "REVIEW" });
    expect(world.w.payments.get("order-0003")).toMatchObject({
      status: "REVIEW",
      reviewReason: "SESSION_NOT_EXTENDABLE: STALE_QUOTE",
    });
    expect(world.w.sessions.get("order-0001")).toEqual(afterFirst);
  });

  it("a different amount from the provider is held for review", async () => {
    await createExtensionCheckout(world.checkout, driver, extendInput());
    const r = await confirmPayment(world.confirm, {
      orderId: "order-0002",
      providerRef: "p2",
      outcome: "SUCCESS",
      amountCents: 100,
    });
    expect(r).toEqual({ ok: true, outcome: "REVIEW" });
    expect(world.w.sessions.get("order-0001")?.endAt).toBe(START + 120 * MINUTE_MS);
  });
});

const refundPolicy = (on = true) => [{ ...policy(1, 0), refundOnEarlyEnd: on }];

describe("endSessionEarly", () => {
  let world: World;
  const end = (who = driver, sessionId = "order-0001") =>
    endSessionEarly(world.endEarly, who, { sessionId });
  beforeEach(async () => {
    world = makeWorld();
    world.w.policies = refundPolicy();
    await startSession(world);
  });

  it("refunds the unused whole units: paid minus the price of the started units used", async () => {
    world.w.time = START + 30 * MINUTE_MS; // 30 min used = 1 started hour = 150
    const r = await end();
    expect(r).toEqual({
      ok: true,
      sessionId: "order-0001",
      refundCents: 150,
      refundStatus: "SUCCEEDED",
    });
    expect(world.w.sessions.get("order-0001")?.status).toBe("ENDED");
    expect(world.w.refundCalls).toEqual([
      { refundId: "order-0001-early-order-0001", amountCents: 150 },
    ]);
    expect(world.w.refunds.get("order-0001-early-order-0001")).toMatchObject({
      status: "SUCCEEDED",
      amountCents: 150,
      requestedBy: "driver1",
      providerRef: "rf-order-0001-early-order-0001",
    });
    expect(world.w.audit).toEqual([
      expect.objectContaining({
        action: "session.endedEarly",
        actorUid: "driver1",
        details: expect.objectContaining({ paidCents: 300, usedCents: 150, refundCents: 150 }),
      }),
    ]);
  });

  it("a started unit counts as used: nothing back after 61 minutes of a 2 hour stay", async () => {
    world.w.time = START + 61 * MINUTE_MS;
    expect(await end()).toEqual({
      ok: true,
      sessionId: "order-0001",
      refundCents: 0,
      refundStatus: "NONE",
    });
    expect(world.w.sessions.get("order-0001")?.status).toBe("ENDED");
    expect(world.w.refunds.size).toBe(0);
    expect(world.w.refundCalls).toEqual([]);
  });

  it("splits the refund over the original payment and the extension, newest first", async () => {
    world.w.time = START + 10 * MINUTE_MS;
    await extend(world); // 1 h more for 150: 450 paid in total
    world.w.time = START + 20 * MINUTE_MS;
    const r = await end(); // used 1 unit (150): refund 300
    expect(r).toMatchObject({ ok: true, refundCents: 300, refundStatus: "SUCCEEDED" });
    expect(world.w.refundCalls).toEqual([
      { refundId: "order-0001-early-order-0002", amountCents: 150 },
      { refundId: "order-0001-early-order-0001", amountCents: 150 },
    ]);
  });

  it("counts a unit an extension has already started as used (90 + 30 minutes, ended at 100)", async () => {
    world = makeWorld();
    world.w.policies = refundPolicy();
    await startSession(world, 90, 300); // 2 started units
    world.w.time = START + 10 * MINUTE_MS;
    await extend(world, 30, 150); // priced from the old end, 1 unit
    world.w.time = START + 100 * MINUTE_MS;
    expect(await end()).toEqual({
      ok: true,
      sessionId: "order-0001",
      refundCents: 0,
      refundStatus: "NONE",
    });
    expect(world.w.refunds.size).toBe(0);
  });

  it("refunds only the pieces not yet started: an extension that has not begun comes back whole", async () => {
    world.w.time = START + 10 * MINUTE_MS;
    await extend(world); // 1 h from START+120
    world.w.time = START + 70 * MINUTE_MS; // 2nd unit of the first stay started, extension not begun
    const r = await end();
    expect(r).toMatchObject({ ok: true, refundCents: 150 });
    expect(world.w.refundCalls).toEqual([
      { refundId: "order-0001-early-order-0002", amountCents: 150 },
    ]);
  });

  it("is not offered when the operator does not refund unused time", async () => {
    world.w.policies = refundPolicy(false);
    expect(await end()).toMatchObject({ ok: false, error: { reason: "EARLY_END_NOT_OFFERED" } });
    expect(world.w.sessions.get("order-0001")?.status).toBe("ACTIVE");
  });

  it("is not offered under a policy stored before the setting existed", async () => {
    const old: Record<string, unknown> = { ...world.w.policies[0]! };
    delete old.refundOnEarlyEnd;
    world.w.policies = [old as never];
    expect(await end()).toMatchObject({ ok: false, error: { reason: "EARLY_END_NOT_OFFERED" } });
  });

  it("only the driver who paid can end it", async () => {
    expect(await end(other)).toMatchObject({ ok: false, error: { code: "PERMISSION_DENIED" } });
    expect(await end({ uid: "" })).toMatchObject({ ok: false, error: { code: "UNAUTHENTICATED" } });
    expect(world.w.sessions.get("order-0001")?.status).toBe("ACTIVE");
  });

  it("an unknown session and a bad id are rejected", async () => {
    expect(await end(driver, "nope")).toMatchObject({
      ok: false,
      error: { reason: "SESSION_NOT_FOUND" },
    });
    expect(await end(driver, "")).toMatchObject({
      ok: false,
      error: { reason: "INVALID_SESSION" },
    });
  });

  it("an EXPIRING session cannot be ended early (the state machine allows it from ACTIVE only)", async () => {
    const s = world.w.sessions.get("order-0001")!;
    world.w.sessions.set("order-0001", { ...s, status: "EXPIRING" });
    world.w.time = START + 115 * MINUTE_MS;
    expect(await end()).toMatchObject({ ok: false, error: { code: "FAILED_PRECONDITION" } });
  });

  it("a provider outage leaves the refund PENDING, and repeating the call finishes it exactly once", async () => {
    world.w.time = START + 30 * MINUTE_MS;
    world.w.refundFails = true;
    expect(await end()).toMatchObject({ ok: true, refundCents: 150, refundStatus: "PENDING" });
    expect(world.w.sessions.get("order-0001")?.status).toBe("ENDED");
    expect(world.w.refunds.get("order-0001-early-order-0001")?.status).toBe("PENDING");

    world.w.refundFails = false;
    expect(await end()).toMatchObject({ ok: true, refundCents: 150, refundStatus: "SUCCEEDED" });
    expect(world.w.refunds.size).toBe(1);
    expect(world.w.refunds.get("order-0001-early-order-0001")?.status).toBe("SUCCEEDED");

    // once settled, a further call does not call the provider again
    const calls = world.w.refundCalls.length;
    expect(await end()).toMatchObject({ ok: true, refundStatus: "SUCCEEDED" });
    expect(world.w.refundCalls.length).toBe(calls);
  });

  it("an already ended session with no refund says so", async () => {
    world.w.time = START + 61 * MINUTE_MS;
    await end();
    expect(await end()).toMatchObject({ ok: false, error: { reason: "ALREADY_ENDED" } });
  });

  it("if the session changed while ending (e.g. an extension landed), nothing is ended or refunded", async () => {
    world.w.time = START + 30 * MINUTE_MS;
    const real = world.endEarly.sessions.endWithRefunds;
    world.endEarly.sessions.endWithRefunds = async (id, expected, next, refunds, audit) => {
      const s = world.w.sessions.get(id)!;
      world.w.sessions.set(id, { ...s, endAt: s.endAt + 60 * MINUTE_MS });
      return real(id, expected, next, refunds, audit);
    };
    expect(await end()).toMatchObject({ ok: false, error: { reason: "SESSION_CHANGED" } });
    expect(world.w.sessions.get("order-0001")?.status).toBe("ACTIVE");
    expect(world.w.refunds.size).toBe(0);
    expect(world.w.refundCalls).toEqual([]);
  });

  it("uses the policy the session started under, not a newer one", async () => {
    world.w.policies = [
      { ...policy(1, 0), refundOnEarlyEnd: true },
      { ...policy(2, START - 1), refundOnEarlyEnd: false },
    ];
    world.w.time = START + 30 * MINUTE_MS;
    expect(await end()).toMatchObject({ ok: true, refundCents: 150 });
  });
});
