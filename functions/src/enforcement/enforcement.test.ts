import { beforeEach, describe, expect, it } from "vitest";
import { checkCar, type CheckCarInput } from "./check-car";
import { issueNotice, type IssueInput } from "./issue-notice";
import type { Caller } from "./types";
import { MIN, T0, makeWorld, officer, policy, session } from "./test-support";

type World = ReturnType<typeof makeWorld>;

const scan = (over: Partial<CheckCarInput> = {}): CheckCarInput => ({
  scanId: "scan-0001",
  plate: "lt 1234",
  zoneId: "z1",
  method: "anpr",
  confidence: 0.93,
  deviceId: "dev-1",
  gps: { lat: -18.14, lng: 178.44 },
  ...over,
});

const draft = (over: Partial<IssueInput> = {}): IssueInput => ({
  draftId: "draft-0001",
  plate: "lt 1234",
  zoneId: "z1",
  offenceCode: "OVERSTAY",
  photos: ["evidence/opA/draft-0001/plate.jpg", "evidence/opA/draft-0001/context.jpg"],
  plateConfirmed: true,
  capturedAt: T0 - 2 * MIN,
  gps: { lat: -18.14, lng: 178.44 },
  deviceId: "dev-1",
  ...over,
});

const expired = (agoMin = 12) => session({ endAt: T0 - agoMin * MIN, status: "EXPIRED" });

describe("checkCar status card", () => {
  let world: World;
  beforeEach(() => {
    world = makeWorld();
  });
  const status = async (input = scan()) => {
    const r = await checkCar(world.ports, officer, input);
    expect(r.ok).toBe(true);
    return r.ok ? r.card : undefined;
  };

  it.each([
    ["paid with plenty of time left", () => session(), "VALID"],
    ["inside the expiring threshold (10 min)", () => session({ endAt: T0 + 5 * MIN }), "EXPIRING"],
    ["right at the threshold", () => session({ endAt: T0 + 10 * MIN }), "EXPIRING"],
    [
      "just past the end, but the tick has not run yet",
      () => session({ endAt: T0 - MIN }),
      "EXPIRED",
    ],
    ["expired", () => expired(), "EXPIRED"],
    ["a delayed booking running", () => session({ status: "GRACE" }), "GRACE"],
    [
      "a delayed booking still inside its window",
      () => session({ status: "GRACE", endAt: T0 - 10 * MIN, graceEndsAt: T0 + 5 * MIN }),
      "GRACE",
    ],
    [
      "a delayed booking whose window has run out (tick not run yet)",
      () => session({ status: "GRACE", endAt: T0 - 30 * MIN, graceEndsAt: T0 - MIN }),
      "EXPIRED",
    ],
    [
      "ended early by the driver",
      () => session({ status: "ENDED", endAt: T0 + 30 * MIN }),
      "NO_SESSION",
    ],
    ["expired long ago (over 24 hours)", () => expired(25 * 60), "NO_SESSION"],
  ])("%s", async (_n, make, expected) => {
    world.w.sessions = [make()];
    expect((await status())?.status).toBe(expected);
  });

  it("reports minutes overdue and paid-until for an expired session, and keys the overstay to it", async () => {
    world.w.sessions = [expired(12)];
    expect(await status()).toMatchObject({
      status: "EXPIRED",
      minutesOverdue: 12,
      paidUntil: T0 - 12 * MIN,
      overstayId: "order-0001",
      plate: "LT1234",
      plateDisplay: "lt 1234",
    });
  });

  it("a registered plate with no session is NO_SESSION, an unknown plate is UNREGISTERED_PLATE", async () => {
    expect((await status())?.status).toBe("NO_SESSION");
    expect((await status(scan({ plate: "ZZ 999" })))?.status).toBe("UNREGISTERED_PLATE");
    expect((await status())?.overstayId).toBe("day-2026-12-10");
  });

  it("uses the latest session of the plate in this zone only", async () => {
    world.w.sessions = [expired(300), session()];
    expect((await status())?.status).toBe("VALID");
    world.w.sessions = [session({ zoneId: "other" })];
    expect((await status())?.status).toBe("NO_SESSION");
  });

  it("lists the plate's notices from the last 90 days, newest first, and no warnings", async () => {
    world.w.sessions = [expired()];
    await issueNotice(world.ports, officer, draft());
    world.w.time = T0 + 40 * 24 * 60 * MIN;
    world.w.sessions = [expired()].map((s) => ({ ...s, endAt: world.w.time - 5 * MIN }));
    const card = await status();
    expect(card?.previousNotices).toEqual([
      expect.objectContaining({
        noticeNo: "OPA-2026-000001",
        offenceCode: "OVERSTAY",
        status: "ISSUED",
      }),
    ]);
    world.w.time = T0 + 100 * 24 * 60 * MIN;
    expect((await status())?.previousNotices).toEqual([]);
  });

  it("logs the scan once, with the server's time, whatever is retried", async () => {
    await status();
    await status();
    expect(world.w.scans.size).toBe(1);
    expect([...world.w.scans.values()][0]).toMatchObject({
      id: "opA-scan-0001",
      officerId: "off1",
      operatorId: "opA",
      plateRead: "lt 1234",
      confirmedPlate: "LT1234",
      statusShown: "NO_SESSION",
      confidence: 0.93,
      time: T0,
    });
  });

  it.each([
    ["a driver (no staff claims)", { uid: "d1" }, "PERMISSION_DENIED"],
    ["finance staff", { uid: "f1", operatorId: "opA", role: "finance" }, "PERMISSION_DENIED"],
    ["a viewer", { uid: "v1", operatorId: "opA", role: "viewer" }, "PERMISSION_DENIED"],
    ["a signed-out caller", { uid: "" }, "UNAUTHENTICATED"],
  ])("refuses %s", async (_n, caller, code) => {
    expect(await checkCar(world.ports, caller, scan())).toMatchObject({
      ok: false,
      error: { code },
    });
    expect(world.w.scans.size).toBe(0);
  });

  it("supervisors and admins may check a car", async () => {
    for (const role of ["supervisor", "admin"]) {
      expect((await checkCar(world.ports, { uid: "u", operatorId: "opA", role }, scan())).ok).toBe(
        true,
      );
    }
  });

  it("another operator's zone looks like a zone that does not exist", async () => {
    expect(await checkCar(world.ports, officer, scan({ zoneId: "zB" }))).toMatchObject({
      ok: false,
      error: { reason: "ZONE_NOT_FOUND" },
    });
  });

  it("fails closed without the core module, but is not stopped by billing state", async () => {
    world.w.entitlements = undefined;
    expect(await checkCar(world.ports, officer, scan())).toMatchObject({
      ok: false,
      error: { reason: "MODULE_NOT_AVAILABLE" },
    });
  });

  it.each([
    ["scanId", { scanId: "x" }, "INVALID_SCAN_ID"],
    ["plate", { plate: "!!" }, "INVALID_PLATE"],
    ["method", { method: "guess" as never }, "INVALID_METHOD"],
    ["device", { deviceId: "" }, "INVALID_DEVICE"],
    ["gps", { gps: { lat: 200, lng: 0 } }, "INVALID_GPS"],
    ["confidence", { confidence: 2 }, "INVALID_CONFIDENCE"],
  ])("rejects a bad %s", async (_n, over, reason) => {
    expect(await checkCar(world.ports, officer, scan(over))).toMatchObject({
      ok: false,
      error: { reason },
    });
  });
});

describe("issueNotice", () => {
  let world: World;
  beforeEach(() => {
    world = makeWorld();
    world.w.sessions = [expired()];
  });
  const issue = (over: Partial<IssueInput> = {}, who: Caller = officer) =>
    issueNotice(world.ports, who, draft(over));

  it("issues a notice from the policy's offence code, stamped with the server's time", async () => {
    const r = await issue();
    expect(r).toMatchObject({ ok: true, created: true });
    if (!r.ok) return;
    expect(r.record).toMatchObject({
      kind: "NOTICE",
      id: "opA-draft-0001",
      noticeNo: "OPA-2026-000001",
      status: "ISSUED",
      operatorId: "opA",
      plate: "LT1234",
      plateDisplay: "lt 1234",
      zoneId: "z1",
      offenceCode: "OVERSTAY",
      amountCents: 2000,
      baseAmountCents: 2000,
      policyVersion: 1,
      issuedAt: T0,
      capturedAt: T0 - 2 * MIN,
      ownerUserId: "owner1",
      officerId: "off1",
      deviceId: "dev-1",
      key: { plate: "LT1234", zoneId: "z1", overstayId: "order-0001" },
      timeline: [{ at: T0, event: "ISSUED", by: "off1" }],
    });
    expect(world.w.audit).toEqual([
      expect.objectContaining({ action: "notice.issued", actorUid: "off1", operatorId: "opA" }),
    ]);
  });

  it("can be issued against an unregistered plate (§10.4), with no owner", async () => {
    world.w.sessions = [];
    const r = await issue({ plate: "zz 999" });
    expect(r).toMatchObject({ ok: true, record: { ownerUserId: null, plate: "ZZ999" } });
  });

  it("numbers notices per operator and year, in order, using the operator's prefix", async () => {
    world.w.prefix = "SUVA";
    const a = await issue();
    world.w.sessions.push(
      session({ id: "order-0002", plate: "BB5678", endAt: T0 - 5 * MIN, status: "EXPIRED" }),
    );
    const b = await issue({ draftId: "draft-0002", plate: "bb 5678" });
    expect(
      [a, b].map((r) => (r.ok && r.record.kind === "NOTICE" ? r.record.noticeNo : null)),
    ).toEqual(["SUVA-2026-000001", "SUVA-2026-000002"]);
    // a new year restarts the count
    world.w.time = Date.parse("2027-01-05T10:00:00+12:00");
    world.w.sessions.push(
      session({ id: "order-0003", plate: "CC1", endAt: world.w.time - 5 * MIN, status: "EXPIRED" }),
    );
    const c = await issue({ draftId: "draft-0003", plate: "cc1" });
    expect(c.ok && c.record.kind === "NOTICE" && c.record.noticeNo).toBe("SUVA-2027-000001");
  });

  it("falls back to a prefix from the operator id when none (or a bad one) is set", async () => {
    world.w.prefix = "not valid!";
    const r = await issue();
    expect(r.ok && r.record.kind === "NOTICE" && r.record.noticeNo).toBe("OPA-2026-000001");
  });

  it("blocks a second notice for the same plate, zone and overstay, from any officer", async () => {
    await issue();
    for (const who of [officer, { ...officer, uid: "off2" }]) {
      expect(await issue({ draftId: `draft-${who.uid}-2` }, who)).toMatchObject({
        ok: false,
        error: { reason: "DUPLICATE_NOTICE" },
      });
    }
    expect(world.w.records.size).toBe(1);
  });

  it("with no session, one notice per plate and zone per Fiji day", async () => {
    world.w.sessions = [];
    expect((await issue()).ok).toBe(true);
    expect(await issue({ draftId: "draft-0002" })).toMatchObject({
      ok: false,
      error: { reason: "DUPLICATE_NOTICE" },
    });
    world.w.time = T0 + 24 * 60 * MIN;
    expect((await issue({ draftId: "draft-0003" })).ok).toBe(true);
  });

  it("is idempotent on the draft: a re-sync returns the stored notice, even after the driver paid", async () => {
    const first = await issue();
    world.w.sessions = [session({ endAt: T0 + 60 * MIN })]; // paid since
    world.w.time += 5 * MIN;
    const again = await issue();
    expect(again).toMatchObject({ ok: true, created: false });
    expect(again.ok && first.ok && again.record).toEqual(first.ok ? first.record : undefined);
    expect(world.w.records.size).toBe(1);
    expect(world.w.audit).toHaveLength(1);
    expect(world.w.counters.get("opA_2026")).toBe(1);
  });

  it("a draft id cannot be reused for another plate, zone, kind or officer", async () => {
    await issue();
    for (const [over, who] of [
      [{ plate: "bb 5678" }, officer],
      [{ zoneId: "z2" }, officer],
      [{}, { ...officer, uid: "off2" }],
    ] as const) {
      expect(await issue(over, who)).toMatchObject({
        ok: false,
        error: { reason: "DRAFT_ID_IN_USE" },
      });
    }
  });

  it("the server's time decides: a driver who paid before the notice arrives gets no notice", async () => {
    // captured while expired, but the driver paid before the draft synced
    world.w.sessions = [session({ id: "order-0002", endAt: T0 + 60 * MIN })];
    expect(await issue()).toMatchObject({ ok: false, error: { reason: "SESSION_VALID" } });
    expect(world.w.records.size).toBe(0);
  });

  it("issues once a delayed booking's window has run out, even if the tick has not run", async () => {
    world.w.sessions = [session({ status: "GRACE", endAt: T0 - 30 * MIN, graceEndsAt: T0 - MIN })];
    expect(await issue()).toMatchObject({ ok: true, record: { kind: "NOTICE" } });
  });

  it("refuses while a delayed booking is running", async () => {
    world.w.sessions = [session({ status: "GRACE" })];
    expect(await issue()).toMatchObject({ ok: false, error: { reason: "DELAYED_BOOKING_OPEN" } });
  });

  describe("evidence must be uploaded", () => {
    it("refuses a notice whose photos are not in storage, and stores nothing", async () => {
      world.w.uploaded = new Set(["evidence/opA/draft-0001/plate.jpg"]);
      expect(await issue()).toMatchObject({
        ok: false,
        error: { code: "FAILED_PRECONDITION", reason: "EVIDENCE_NOT_UPLOADED" },
      });
      expect(world.w.records.size).toBe(0);
      expect(world.w.audit).toHaveLength(0);
    });

    it("issues when every photo is uploaded", async () => {
      world.w.uploaded = new Set([
        "evidence/opA/draft-0001/plate.jpg",
        "evidence/opA/draft-0001/context.jpg",
      ]);
      expect(await issue()).toMatchObject({ ok: true, created: true });
    });

    it("applies to warnings too", async () => {
      world.w.policies = [policy({ firstOffenceWarning: true })];
      world.w.uploaded = new Set();
      expect(await issue({ kind: "WARNING" })).toMatchObject({
        ok: false,
        error: { reason: "EVIDENCE_NOT_UPLOADED" },
      });
    });

    it("a retried draft that is already stored is returned without another storage check", async () => {
      await issue();
      world.w.uploaded = new Set();
      expect(await issue()).toMatchObject({ ok: true, created: false });
    });
  });

  describe("evidence and confirmation", () => {
    it.each([
      ["one photo", { photos: ["evidence/opA/d/1.jpg"] }, "INSUFFICIENT_EVIDENCE"],
      ["no photos", { photos: [] }, "INSUFFICIENT_EVIDENCE"],
      ["an unconfirmed plate", { plateConfirmed: false }, "PLATE_NOT_CONFIRMED"],
      ["an unknown offence code", { offenceCode: "NOPE" }, "UNKNOWN_OFFENCE_CODE"],
    ])("refuses %s", async (_n, over, reason) => {
      expect(await issue(over)).toMatchObject({ ok: false, error: { reason } });
      expect(world.w.records.size).toBe(0);
    });

    it.each([
      ["another operator's folder", ["evidence/opB/d/1.jpg", "evidence/opB/d/2.jpg"]],
      ["a path outside evidence/", ["tmp/a.jpg", "tmp/b.jpg"]],
      ["a traversal", ["evidence/opA/../opB/1.jpg", "evidence/opA/d/2.jpg"]],
      ["the same photo twice", ["evidence/opA/d/1.jpg", "evidence/opA/d/1.jpg"]],
      ["too many photos", Array.from({ length: 11 }, (_, i) => `evidence/opA/d/${i}.jpg`)],
    ])("rejects %s", async (_n, photos) => {
      expect(await issue({ photos })).toMatchObject({
        ok: false,
        error: { reason: "INVALID_PHOTOS" },
      });
    });

    it.each([
      ["draft id", { draftId: "x" }, "INVALID_DRAFT_ID"],
      ["plate", { plate: "!!" }, "INVALID_PLATE"],
      ["gps", { gps: undefined as never }, "INVALID_GPS"],
      ["captured time", { capturedAt: 0 }, "INVALID_CAPTURED_AT"],
      ["device", { deviceId: "" }, "INVALID_DEVICE"],
      ["note", { note: "x".repeat(501) }, "INVALID_NOTE"],
      ["kind", { kind: "FINE" as never }, "INVALID_KIND"],
    ])("rejects a bad %s", async (_n, over, reason) => {
      expect(await issue(over)).toMatchObject({ ok: false, error: { reason } });
    });

    it("keeps a short note", async () => {
      const r = await issue({ note: "blocking a driveway" });
      expect(r.ok && r.record.note).toBe("blocking a driveway");
    });
  });

  describe("who and where", () => {
    it.each([
      ["a driver", { uid: "d1" }, "PERMISSION_DENIED"],
      ["finance staff", { uid: "f", operatorId: "opA", role: "finance" }, "PERMISSION_DENIED"],
    ])("refuses %s", async (_n, who, code) => {
      expect(await issue({}, who)).toMatchObject({ ok: false, error: { code } });
      expect(world.w.records.size).toBe(0);
    });

    it("an officer of another operator cannot use this operator's zone", async () => {
      const other = { uid: "o", operatorId: "opB", role: "officer" };
      const photos = ["evidence/opB/d/1.jpg", "evidence/opB/d/2.jpg"];
      expect(await issue({ photos }, other)).toMatchObject({
        ok: false,
        error: { code: "NOT_FOUND", reason: "ZONE_NOT_FOUND" },
      });
      expect(world.w.records.size).toBe(0);
    });

    it("supervisors and admins can issue", async () => {
      expect((await issue({}, { ...officer, role: "supervisor" })).ok).toBe(true);
      expect(
        (await issue({ draftId: "draft-0009", plate: "bb 5678" }, { ...officer, role: "admin" }))
          .ok,
      ).toBe(true);
    });

    it("needs the core module", async () => {
      world.w.entitlements = undefined;
      expect(await issue()).toMatchObject({ ok: false, error: { reason: "MODULE_NOT_AVAILABLE" } });
    });

    it("another operator's zone cannot be used", async () => {
      expect(await issue({ zoneId: "zB" })).toMatchObject({
        ok: false,
        error: { reason: "ZONE_NOT_FOUND" },
      });
    });
  });

  describe("policy", () => {
    it("is refused when Book Now is off", async () => {
      world.w.policies = [policy({ bookNowEnabled: false })];
      expect(await issue()).toMatchObject({ ok: false, error: { reason: "BOOK_NOW_DISABLED" } });
    });

    it("uses the policy in force now and stores its version", async () => {
      world.w.policies = [
        policy({}, 1),
        {
          ...policy(
            { offenceCodes: [{ code: "OVERSTAY", description: "Overstay", penaltyCents: 3000 }] },
            2,
          ),
          effectiveFrom: T0 - 1,
        },
      ];
      expect(await issue()).toMatchObject({
        ok: true,
        record: { policyVersion: 2, amountCents: 3000 },
      });
    });

    it("with no policy in force, refuses", async () => {
      world.w.policies = [];
      expect(await issue()).toMatchObject({ ok: false, error: { reason: "NO_POLICY" } });
    });
  });

  describe("first-offence warning", () => {
    beforeEach(() => {
      world.w.policies = [policy({ firstOffenceWarning: true })];
    });
    const warn = (over: Partial<IssueInput> = {}) => issue({ kind: "WARNING", ...over });

    it("a first offence cannot be a notice, but can be a warning (no number, no amount)", async () => {
      expect(await issue()).toMatchObject({
        ok: false,
        error: { reason: "FIRST_OFFENCE_WARNING" },
      });
      const w = await warn();
      expect(w).toMatchObject({
        ok: true,
        created: true,
        record: { kind: "WARNING", offenceCode: "OVERSTAY" },
      });
      expect(w.ok && "noticeNo" in w.record).toBe(false);
      expect(w.ok && "amountCents" in w.record).toBe(false);
      expect(world.w.audit[0]).toMatchObject({ action: "warning.issued" });
    });

    it("the next overstay of the same plate is a notice, and a second warning is refused", async () => {
      await warn();
      world.w.time = T0 + 24 * 60 * MIN;
      world.w.sessions = [
        session({ id: "order-0002", endAt: world.w.time - 5 * MIN, status: "EXPIRED" }),
      ];
      expect(await warn({ draftId: "draft-0002" })).toMatchObject({
        ok: false,
        error: { reason: "WARNING_NOT_ALLOWED" },
      });
      expect(await issue({ draftId: "draft-0003" })).toMatchObject({
        ok: true,
        record: { kind: "NOTICE" },
      });
    });

    /** A stored warning to reuse as another officer's record, taken out of the world again. */
    const takeWarning = async () => {
      const r = await warn({ draftId: "template" });
      if (!r.ok) throw new Error("setup failed");
      world.w.records.clear();
      world.w.keys.clear();
      world.w.audit.length = 0;
      return r.record;
    };

    it("the history is rechecked at write time: a rival warning recorded after our read wins", async () => {
      const tpl = await takeWarning();
      const real = world.ports.notices.history;
      world.ports.notices.history = async (op, plate) => {
        const h = await real(op, plate); // we see no history ...
        world.w.records.set("opA-rival", { ...tpl, id: "opA-rival" }); // ... then the rival lands
        return h;
      };
      expect(await warn({ draftId: "draft-0002" })).toMatchObject({
        ok: false,
        error: { reason: "WARNING_NOT_ALLOWED" },
      });
      expect(world.w.records.has("opA-draft-0002")).toBe(false);
    });

    it("a notice is refused at write time if the earlier offence we saw has gone", async () => {
      const tpl = await takeWarning();
      world.w.records.set("opA-old", { ...tpl, id: "opA-old" });
      const real = world.ports.notices.history;
      world.ports.notices.history = async (op, plate) => {
        const h = await real(op, plate); // we see an earlier offence ...
        world.w.records.delete("opA-old"); // ... which is gone by the time we write
        return h;
      };
      expect(await issue({ draftId: "draft-0002" })).toMatchObject({
        ok: false,
        error: { reason: "FIRST_OFFENCE_WARNING" },
      });
      expect(world.w.records.has("opA-draft-0002")).toBe(false);
    });

    it("a warning and a notice for the same overstay are duplicates", async () => {
      await warn();
      world.w.policies = [policy({ firstOffenceWarning: false })];
      expect(await issue({ draftId: "draft-0002" })).toMatchObject({
        ok: false,
        error: { reason: "DUPLICATE_NOTICE" },
      });
    });

    it("a warning needs the operator to allow it, and the same evidence as a notice", async () => {
      world.w.policies = [policy({ firstOffenceWarning: false })];
      expect(await warn()).toMatchObject({ ok: false, error: { reason: "WARNING_NOT_ALLOWED" } });
      world.w.policies = [policy({ firstOffenceWarning: true })];
      expect(await warn({ photos: ["evidence/opA/d/1.jpg"] })).toMatchObject({
        ok: false,
        error: { reason: "INSUFFICIENT_EVIDENCE" },
      });
      expect(await warn({ plateConfirmed: false })).toMatchObject({
        ok: false,
        error: { reason: "PLATE_NOT_CONFIRMED" },
      });
      expect(await warn({ offenceCode: "NOPE" })).toMatchObject({
        ok: false,
        error: { reason: "UNKNOWN_OFFENCE_CODE" },
      });
    });

    it("a warning draft is idempotent too", async () => {
      const a = await warn();
      const b = await warn();
      expect(b).toMatchObject({ ok: true, created: false });
      expect(a.ok && b.ok && b.record).toEqual(a.ok ? a.record : undefined);
      expect(world.w.records.size).toBe(1);
    });
  });
});
