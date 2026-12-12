import { beforeEach, describe, expect, it } from "vitest";
import {
  addVehicle,
  ensureProfile,
  releaseVehicle,
  requestIdentityReview,
  updateProfile,
} from "./register";
import { decideIdentity, decideVehicle, dismissClaim, reassignVehicle } from "./review";
import { identityGate, routedOwner } from "./routing";
import { REVIEWER, T0, makeWorld, user, vehicle } from "./test-support";
import { MAX_VEHICLES_PER_USER } from "./types";

let t: ReturnType<typeof makeWorld>;
beforeEach(() => {
  t = makeWorld();
});
const reason = (extra: Record<string, unknown> = {}) => ({ reason: "checked", ...extra });
const fails = (r: { ok: boolean }, code: string, why: string) => {
  expect(r.ok).toBe(false);
  expect((r as unknown as { error: { code: string; reason: string } }).error).toMatchObject({
    code,
    reason: why,
  });
};

describe("ensureProfile", () => {
  it("creates an unverified profile with the phone from sign-in, once", async () => {
    const a = await ensureProfile(t.ports, { uid: "d1", phone: "+6799000000" });
    expect(a).toMatchObject({ ok: true, created: true });
    expect(t.w.users.get("d1")).toMatchObject({
      identityStatus: "UNVERIFIED",
      phone: "+6799000000",
    });
    t.w.time += 1000;
    const b = await ensureProfile(t.ports, { uid: "d1", phone: "+6791111111" });
    expect(b).toMatchObject({ ok: true, created: false });
    expect(t.w.users.get("d1")!.phone).toBe("+6799000000");
    expect(t.w.users.get("d1")!.createdAt).toBe(T0);
  });
  it("needs a signed-in caller", async () => {
    fails(await ensureProfile(t.ports, { uid: "" }), "UNAUTHENTICATED", "SIGN_IN_REQUIRED");
  });
});

describe("updateProfile", () => {
  it("sets name and language so a new driver can reach the identity check", async () => {
    await ensureProfile(t.ports, { uid: "d1" });
    fails(
      await requestIdentityReview(t.ports, { uid: "d1" }),
      "FAILED_PRECONDITION",
      "NAME_REQUIRED",
    );
    const r = await updateProfile(t.ports, { uid: "d1" }, { name: " Asha Devi ", language: "en" });
    expect(r).toMatchObject({ ok: true, user: { name: "Asha Devi", language: "en" } });
    expect(await requestIdentityReview(t.ports, { uid: "d1" })).toMatchObject({ ok: true });
    expect(t.w.users.get("d1")!.identityStatus).toBe("PENDING");
  });
  it("changes only what is given, and keeps the identity fields", async () => {
    t.w.users.set(
      "d1",
      user("d1", { identityStatus: "VERIFIED", identityRef: "r1", language: "en" }),
    );
    await updateProfile(t.ports, { uid: "d1" }, { name: "New Name" });
    expect(t.w.users.get("d1")).toMatchObject({
      name: "New Name",
      language: "en",
      identityStatus: "VERIFIED",
      identityRef: "r1",
    });
  });
  it("applies the same limits as the rules and needs a profile", async () => {
    t.w.users.set("d1", user("d1"));
    fails(
      await updateProfile(t.ports, { uid: "d1" }, { name: "x".repeat(101) }),
      "INVALID_ARGUMENT",
      "INVALID_DETAILS",
    );
    fails(
      await updateProfile(t.ports, { uid: "d1" }, { language: "x".repeat(21) }),
      "INVALID_ARGUMENT",
      "INVALID_DETAILS",
    );
    fails(await updateProfile(t.ports, { uid: "d1" }, {}), "INVALID_ARGUMENT", "NOTHING_TO_UPDATE");
    fails(
      await updateProfile(t.ports, { uid: "zz" }, { name: "A" }),
      "FAILED_PRECONDITION",
      "PROFILE_REQUIRED",
    );
    fails(
      await updateProfile(t.ports, { uid: "" }, { name: "A" }),
      "UNAUTHENTICATED",
      "SIGN_IN_REQUIRED",
    );
  });
});

describe("requestIdentityReview", () => {
  it("needs a profile and a name", async () => {
    fails(
      await requestIdentityReview(t.ports, { uid: "d1" }),
      "FAILED_PRECONDITION",
      "PROFILE_REQUIRED",
    );
    t.w.users.set("d1", user("d1", { name: " " }));
    fails(
      await requestIdentityReview(t.ports, { uid: "d1" }),
      "FAILED_PRECONDITION",
      "NAME_REQUIRED",
    );
  });
  it("moves to PENDING, and a repeat or a verified driver changes nothing", async () => {
    t.w.users.set("d1", user("d1"));
    await requestIdentityReview(t.ports, { uid: "d1" });
    expect(t.w.users.get("d1")!.identityStatus).toBe("PENDING");
    await requestIdentityReview(t.ports, { uid: "d1" });
    expect(t.w.audit).toHaveLength(1);
    t.w.users.set("d2", user("d2", { identityStatus: "VERIFIED" }));
    await requestIdentityReview(t.ports, { uid: "d2" });
    expect(t.w.users.get("d2")!.identityStatus).toBe("VERIFIED");
  });
  it("lets a rejected driver ask again", async () => {
    t.w.users.set("d1", user("d1", { identityStatus: "REJECTED" }));
    await requestIdentityReview(t.ports, { uid: "d1" });
    expect(t.w.users.get("d1")!.identityStatus).toBe("PENDING");
  });
});

describe("addVehicle", () => {
  beforeEach(() => {
    t.w.users.set("d1", user("d1"));
    t.w.users.set("d2", user("d2"));
  });
  it("normalises the plate, keeps the display text and starts unverified", async () => {
    const r = await addVehicle(
      t.ports,
      { uid: "d1" },
      { plate: " lt-12 34 ", make: "Toyota", colour: "Red" },
    );
    expect(r).toMatchObject({ ok: true, created: true });
    expect(t.w.vehicles.get("LT1234")).toEqual({
      plate: "LT1234",
      plateDisplay: "lt-12 34",
      ownerUserId: "d1",
      make: "Toyota",
      colour: "Red",
      verified: false,
      createdAt: T0,
    });
  });
  it("rejects a bad plate, long details and a missing profile", async () => {
    fails(
      await addVehicle(t.ports, { uid: "d1" }, { plate: "!!" }),
      "INVALID_ARGUMENT",
      "INVALID_PLATE",
    );
    fails(
      await addVehicle(t.ports, { uid: "d1" }, { plate: "AB12", make: "x".repeat(41) }),
      "INVALID_ARGUMENT",
      "INVALID_DETAILS",
    );
    fails(
      await addVehicle(t.ports, { uid: "d1" }, { plate: "AB12", model: 5 as unknown as string }),
      "INVALID_ARGUMENT",
      "INVALID_DETAILS",
    );
    fails(
      await addVehicle(t.ports, { uid: "nobody" }, { plate: "AB12" }),
      "FAILED_PRECONDITION",
      "PROFILE_REQUIRED",
    );
    fails(
      await addVehicle(t.ports, { uid: "" }, { plate: "AB12" }),
      "UNAUTHENTICATED",
      "SIGN_IN_REQUIRED",
    );
  });
  it("is idempotent for the same owner and keeps a verified vehicle verified", async () => {
    t.w.vehicles.set("AB12", vehicle("AB12", "d1", { verified: true }));
    const r = await addVehicle(t.ports, { uid: "d1" }, { plate: "ab 12" });
    expect(r).toMatchObject({ ok: true, created: false });
    expect(t.w.vehicles.get("AB12")!.verified).toBe(true);
  });
  it("refuses a plate another account holds and flags it once", async () => {
    t.w.vehicles.set("AB12", vehicle("AB12", "d1", { verified: true }));
    fails(
      await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" }),
      "ALREADY_EXISTS",
      "PLATE_ALREADY_REGISTERED",
    );
    expect(t.w.claims.get("AB12_d2")).toMatchObject({
      status: "OPEN",
      claimantUserId: "d2",
      currentOwnerUserId: "d1",
    });
    expect(t.w.vehicles.get("AB12")!.ownerUserId).toBe("d1");
    await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" });
    expect(t.w.audit.filter((a) => a.action === "plate.claimed")).toHaveLength(1);
  });
  it("caps the vehicles on one account", async () => {
    for (let i = 0; i < MAX_VEHICLES_PER_USER; i++) {
      expect((await addVehicle(t.ports, { uid: "d1" }, { plate: `CAR${i}` })).ok).toBe(true);
    }
    fails(
      await addVehicle(t.ports, { uid: "d1" }, { plate: "ONEMORE" }),
      "FAILED_PRECONDITION",
      "VEHICLE_LIMIT",
    );
  });
});

describe("releaseVehicle", () => {
  beforeEach(() => {
    t.w.users.set("d1", user("d1"));
    t.w.users.set("d2", user("d2"));
    t.w.vehicles.set("AB12", vehicle("AB12", "d1", { verified: true }));
  });
  it("only the owner can release; a repeat is harmless", async () => {
    fails(
      await releaseVehicle(t.ports, { uid: "d2" }, { plate: "ab12" }),
      "PERMISSION_DENIED",
      "NOT_VEHICLE_OWNER",
    );
    expect(await releaseVehicle(t.ports, { uid: "d1" }, { plate: "ab12" })).toMatchObject({
      released: true,
    });
    expect(t.w.vehicles.has("AB12")).toBe(false);
    expect(await releaseVehicle(t.ports, { uid: "d1" }, { plate: "ab12" })).toMatchObject({
      released: false,
    });
  });
  it("closes open claims so the next person can register", async () => {
    await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" });
    await releaseVehicle(t.ports, { uid: "d1" }, { plate: "AB12" });
    expect(t.w.claims.get("AB12_d2")).toMatchObject({
      status: "RESOLVED",
      resolution: "RELEASED_BY_OWNER",
    });
    expect(await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" })).toMatchObject({
      created: true,
    });
  });
  it("rejects a bad plate", async () => {
    fails(
      await releaseVehicle(t.ports, { uid: "d1" }, { plate: "" }),
      "INVALID_ARGUMENT",
      "INVALID_PLATE",
    );
  });
});

describe("reviewer: identity", () => {
  beforeEach(() => t.w.users.set("d1", user("d1", { identityStatus: "PENDING" })));
  it("is for reviewers only, with a reason", async () => {
    const input = { uid: "d1", decision: "APPROVE" as const, ...reason() };
    fails(
      await decideIdentity(t.ports, { uid: "x" }, input),
      "PERMISSION_DENIED",
      "NOT_A_REVIEWER",
    );
    fails(
      await decideIdentity(t.ports, { uid: "x", platformRole: "support" }, input),
      "PERMISSION_DENIED",
      "NOT_A_REVIEWER",
    );
    fails(await decideIdentity(t.ports, { uid: "" }, input), "UNAUTHENTICATED", "SIGN_IN_REQUIRED");
    fails(
      await decideIdentity(t.ports, REVIEWER, { ...input, reason: " " }),
      "INVALID_ARGUMENT",
      "REASON_REQUIRED",
    );
    expect(t.w.users.get("d1")!.identityStatus).toBe("PENDING");
  });
  it("approves with a reference, and a super admin may too", async () => {
    await decideIdentity(
      t.ports,
      { uid: "s", platformRole: "superAdmin" },
      { uid: "d1", decision: "APPROVE", ...reason(), identityRef: "chk-1" },
    );
    expect(t.w.users.get("d1")).toMatchObject({ identityStatus: "VERIFIED", identityRef: "chk-1" });
    expect(t.w.audit.at(-1)).toMatchObject({ action: "identity.verified", actorUid: "s" });
  });
  it("rejects, and only a PENDING request can be decided", async () => {
    await decideIdentity(t.ports, REVIEWER, { uid: "d1", decision: "REJECT", ...reason() });
    expect(t.w.users.get("d1")!.identityStatus).toBe("REJECTED");
    fails(
      await decideIdentity(t.ports, REVIEWER, { uid: "d1", decision: "APPROVE", ...reason() }),
      "FAILED_PRECONDITION",
      "NOT_PENDING",
    );
    expect(
      await decideIdentity(t.ports, REVIEWER, { uid: "d1", decision: "REJECT", ...reason() }),
    ).toMatchObject({ ok: true });
    expect(t.w.audit.filter((a) => a.action === "identity.rejected")).toHaveLength(1);
  });
  it("rejects unknown drivers, bad decisions and long references", async () => {
    fails(
      await decideIdentity(t.ports, REVIEWER, { uid: "zz", decision: "APPROVE", ...reason() }),
      "NOT_FOUND",
      "USER_NOT_FOUND",
    );
    fails(
      await decideIdentity(t.ports, REVIEWER, {
        uid: "d1",
        decision: "MAYBE" as "APPROVE",
        ...reason(),
      }),
      "INVALID_ARGUMENT",
      "INVALID_DECISION",
    );
    fails(
      await decideIdentity(t.ports, REVIEWER, {
        uid: "d1",
        decision: "APPROVE",
        ...reason(),
        identityRef: "x".repeat(101),
      }),
      "INVALID_ARGUMENT",
      "INVALID_REF",
    );
  });
});

describe("reviewer: vehicles", () => {
  beforeEach(() => {
    t.w.users.set("d1", user("d1", { identityStatus: "VERIFIED" }));
    t.w.users.set("d2", user("d2", { identityStatus: "PENDING" }));
    t.w.vehicles.set("AB12", vehicle("AB12", "d1"));
    t.w.vehicles.set("CD34", vehicle("CD34", "d2"));
  });
  it("verifies a vehicle whose owner is verified", async () => {
    const r = await decideVehicle(t.ports, REVIEWER, {
      plate: "AB12",
      decision: "APPROVE",
      ...reason(),
    });
    expect(r).toMatchObject({ ok: true, removed: false });
    expect(t.w.vehicles.get("AB12")).toMatchObject({
      verified: true,
      verifiedBy: "rev1",
      verifiedAt: T0,
    });
    expect(
      await decideVehicle(t.ports, REVIEWER, { plate: "AB12", decision: "APPROVE", ...reason() }),
    ).toMatchObject({ ok: true });
    expect(t.w.audit.filter((a) => a.action === "vehicle.verified")).toHaveLength(1);
  });
  it("will not verify a vehicle for an unverified owner", async () => {
    fails(
      await decideVehicle(t.ports, REVIEWER, { plate: "CD34", decision: "APPROVE", ...reason() }),
      "FAILED_PRECONDITION",
      "OWNER_NOT_VERIFIED",
    );
    expect(t.w.vehicles.get("CD34")!.verified).toBe(false);
  });
  it("rejecting removes the registration and frees the plate", async () => {
    await decideVehicle(t.ports, REVIEWER, { plate: "CD34", decision: "REJECT", ...reason() });
    expect(t.w.vehicles.has("CD34")).toBe(false);
    expect(t.w.audit.at(-1)).toMatchObject({ action: "vehicle.rejected" });
  });
  it("guards callers and inputs", async () => {
    fails(
      await decideVehicle(
        t.ports,
        { uid: "d1" },
        { plate: "AB12", decision: "APPROVE", ...reason() },
      ),
      "PERMISSION_DENIED",
      "NOT_A_REVIEWER",
    );
    fails(
      await decideVehicle(t.ports, REVIEWER, { plate: "ZZ99", decision: "APPROVE", ...reason() }),
      "NOT_FOUND",
      "VEHICLE_NOT_FOUND",
    );
    fails(
      await decideVehicle(t.ports, REVIEWER, {
        plate: "AB12",
        decision: "x" as "APPROVE",
        ...reason(),
      }),
      "INVALID_ARGUMENT",
      "INVALID_DECISION",
    );
  });
});

describe("reviewer: claims", () => {
  beforeEach(() => {
    t.w.users.set("d1", user("d1", { identityStatus: "VERIFIED" }));
    t.w.users.set("d2", user("d2"));
    t.w.vehicles.set(
      "AB12",
      vehicle("AB12", "d1", { verified: true, verifiedAt: T0, verifiedBy: "rev0" }),
    );
  });
  it("reassigning moves the plate to an unverified registration and closes every open claim", async () => {
    await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" });
    const r = await reassignVehicle(t.ports, REVIEWER, {
      plate: "AB12",
      toUserId: "d2",
      ...reason(),
    });
    expect(r).toMatchObject({ ok: true });
    const v = t.w.vehicles.get("AB12")!;
    expect(v).toMatchObject({ ownerUserId: "d2", verified: false });
    expect(v.verifiedBy).toBeUndefined();
    expect(routedOwner(v)).toBeNull();
    expect(t.w.claims.get("AB12_d2")).toMatchObject({
      status: "RESOLVED",
      resolution: "REASSIGNED",
    });
    expect(
      await reassignVehicle(t.ports, REVIEWER, { plate: "AB12", toUserId: "d2", ...reason() }),
    ).toMatchObject({ ok: true });
    expect(t.w.audit.filter((a) => a.action === "vehicle.reassigned")).toHaveLength(1);
  });
  it("checks the vehicle, the new owner, the cap and the caller", async () => {
    fails(
      await reassignVehicle(t.ports, REVIEWER, { plate: "NOPE", toUserId: "d2", ...reason() }),
      "NOT_FOUND",
      "VEHICLE_NOT_FOUND",
    );
    fails(
      await reassignVehicle(t.ports, REVIEWER, { plate: "AB12", toUserId: "ghost", ...reason() }),
      "NOT_FOUND",
      "USER_NOT_FOUND",
    );
    fails(
      await reassignVehicle(t.ports, { uid: "d1" }, { plate: "AB12", toUserId: "d2", ...reason() }),
      "PERMISSION_DENIED",
      "NOT_A_REVIEWER",
    );
    for (let i = 0; i < MAX_VEHICLES_PER_USER; i++)
      t.w.vehicles.set(`X${i}`, vehicle(`X${i}`, "d2"));
    fails(
      await reassignVehicle(t.ports, REVIEWER, { plate: "AB12", toUserId: "d2", ...reason() }),
      "FAILED_PRECONDITION",
      "VEHICLE_LIMIT",
    );
  });
  it("dismissing a claim leaves the plate with its owner", async () => {
    await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" });
    expect(
      await dismissClaim(t.ports, REVIEWER, { claimId: "AB12_d2", ...reason() }),
    ).toMatchObject({ dismissed: true });
    expect(t.w.claims.get("AB12_d2")).toMatchObject({
      status: "RESOLVED",
      resolution: "DISMISSED",
    });
    expect(t.w.vehicles.get("AB12")!.ownerUserId).toBe("d1");
    expect(
      await dismissClaim(t.ports, REVIEWER, { claimId: "AB12_d2", ...reason() }),
    ).toMatchObject({ dismissed: false });
    fails(
      await dismissClaim(t.ports, REVIEWER, { claimId: "nope", ...reason() }),
      "NOT_FOUND",
      "CLAIM_NOT_FOUND",
    );
    fails(
      await dismissClaim(t.ports, { uid: "d1" }, { claimId: "AB12_d2", ...reason() }),
      "PERMISSION_DENIED",
      "NOT_A_REVIEWER",
    );
  });
  it("a dismissed claim can be raised again", async () => {
    await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" });
    await dismissClaim(t.ports, REVIEWER, { claimId: "AB12_d2", ...reason() });
    await addVehicle(t.ports, { uid: "d2" }, { plate: "AB12" });
    expect(t.w.claims.get("AB12_d2")!.status).toBe("OPEN");
  });
});

describe("routing", () => {
  it("routes only to the owner of a verified vehicle", () => {
    expect(routedOwner(vehicle("A1", "d1", { verified: true }))).toBe("d1");
    expect(routedOwner(vehicle("A1", "d1"))).toBeNull();
    expect(routedOwner(undefined)).toBeNull();
  });
  it("identity gate: off by default, and only bites from the second session", () => {
    const off = { requireIdentityForSecondSession: false };
    const on = { requireIdentityForSecondSession: true };
    expect(identityGate(off, undefined, 5)).toEqual({ allowed: true });
    expect(identityGate(on, undefined, 0)).toEqual({ allowed: true });
    expect(identityGate(on, { identityStatus: "PENDING" }, 1)).toEqual({
      allowed: false,
      reason: "IDENTITY_REQUIRED",
    });
    expect(identityGate(on, undefined, 1)).toEqual({ allowed: false, reason: "IDENTITY_REQUIRED" });
    expect(identityGate(on, { identityStatus: "VERIFIED" }, 3)).toEqual({ allowed: true });
  });
});
