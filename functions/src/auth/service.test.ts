import { beforeEach, describe, expect, it } from "vitest";
import {
  INVITE_TTL_MS,
  acceptInvite,
  changeRole,
  deactivateStaff,
  inviteStaff,
  revokeInvite,
  type AuditEntry,
  type AuthPorts,
} from "./service";
import type { Caller, StaffClaims, StaffInvite, StaffRecord } from "./types";

const T0 = Date.parse("2026-12-10T00:00:00Z");

/** In-memory ports. Records every claim change so tests can assert on security-relevant order. */
function makeWorld(over: { requireMfa?: boolean } = {}) {
  const w = {
    time: T0,
    seq: 0,
    staff: new Map<string, StaffRecord>(),
    invites: new Map<string, StaffInvite>(),
    claims: new Map<string, StaffClaims | null>(),
    revoked: [] as string[],
    audit: [] as AuditEntry[],
    mails: [] as StaffInvite[],
    calls: [] as string[],
    beforeChange: undefined as (() => void) | undefined,
  };
  const ports: AuthPorts = {
    now: () => w.time,
    newId: () => `id${++w.seq}`,
    requireMfa: over.requireMfa ?? false,
    directory: {
      async setStaffClaims(uid, claims) {
        w.calls.push(`claims:${uid}`);
        w.claims.set(uid, claims);
      },
      async revokeSessions(uid) {
        w.calls.push(`revoke:${uid}`);
        w.revoked.push(uid);
      },
    },
    store: {
      async getStaff(uid) {
        return w.staff.get(uid);
      },
      async getInvite(id) {
        return w.invites.get(id);
      },
      async findPendingInvite(operatorId, email) {
        return [...w.invites.values()].find(
          (i) => i.operatorId === operatorId && i.email === email && i.status === "pending",
        );
      },
      async putInvite(i) {
        w.invites.set(i.id, i);
      },
      async updateInvite(id, patch) {
        const i = w.invites.get(id);
        if (i) w.invites.set(id, { ...i, ...patch });
      },
      async acceptInvite(id, staff) {
        const i = w.invites.get(id);
        if (!i || i.status !== "pending") return false;
        w.invites.set(id, { ...i, status: "accepted", acceptedBy: staff.uid });
        w.staff.set(staff.uid, staff);
        return true;
      },
      async changeStaff(uid, patch, now) {
        w.beforeChange?.();
        const s = w.staff.get(uid);
        if (!s) return "NOT_FOUND";
        if (s.status !== "active")
          return patch.role === undefined && patch.status === "disabled" ? s : "NOT_FOUND";
        const next = { ...s, ...patch, updatedAt: now };
        const admins = [...w.staff.values()].filter(
          (x) => x.operatorId === s.operatorId && x.role === "admin" && x.status === "active",
        ).length;
        const losesAdmin =
          s.role === "admin" &&
          s.status === "active" &&
          (next.role !== "admin" || next.status !== "active");
        if (losesAdmin && admins <= 1) return "LAST_ADMIN";
        w.staff.set(uid, next);
        return next;
      },
    },
    audit: {
      async append(e) {
        w.audit.push(e);
      },
    },
    mailer: {
      async sendStaffInvite(i) {
        w.mails.push(i);
      },
    },
  };
  const addStaff = (
    uid: string,
    role: StaffRecord["role"],
    operatorId = "opA",
    status: StaffRecord["status"] = "active",
  ) =>
    w.staff.set(uid, {
      uid,
      operatorId,
      role,
      email: `${uid}@x.test`,
      status,
      invitedBy: "seed",
      createdAt: T0,
      updatedAt: T0,
    });
  return { w, ports, addStaff };
}

const admin: Caller = { uid: "adm1", operatorId: "opA", role: "admin", secondFactor: true };
const supervisor: Caller = {
  uid: "sup1",
  operatorId: "opA",
  role: "supervisor",
  secondFactor: true,
};
const ops: Caller = { uid: "plat1", platformRole: "ops", secondFactor: true };

describe("inviteStaff", () => {
  let world: ReturnType<typeof makeWorld>;
  beforeEach(() => {
    world = makeWorld();
  });

  it("creates a single-use invite that expires in 7 days, mails it, and audits it", async () => {
    const r = await inviteStaff(world.ports, admin, {
      operatorId: "opA",
      email: " New@Example.com ",
      role: "officer",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.invite).toMatchObject({
      operatorId: "opA",
      email: "new@example.com",
      role: "officer",
      status: "pending",
      invitedBy: "adm1",
      expiresAt: T0 + INVITE_TTL_MS,
    });
    expect(world.w.mails).toHaveLength(1);
    expect(world.w.audit).toMatchObject([
      { action: "staff.invite", actorUid: "adm1", operatorId: "opA" },
    ]);
  });

  it("platform ops can invite the first operator admin", async () => {
    const r = await inviteStaff(world.ports, ops, {
      operatorId: "opA",
      email: "boss@x.test",
      role: "admin",
    });
    expect(r.ok).toBe(true);
  });

  it.each([
    [
      "supervisor inviting a viewer",
      supervisor,
      { operatorId: "opA", email: "a@x.test", role: "viewer" },
      "ROLE_NOT_ASSIGNABLE",
    ],
    [
      "admin of another operator",
      admin,
      { operatorId: "opB", email: "a@x.test", role: "officer" },
      "OTHER_TENANT",
    ],
    [
      "platform ops inviting an officer",
      ops,
      { operatorId: "opA", email: "a@x.test", role: "officer" },
      "PLATFORM_CAN_ONLY_INVITE_ADMIN",
    ],
    [
      "a driver",
      { uid: "d1" },
      { operatorId: "opA", email: "a@x.test", role: "officer" },
      "NOT_STAFF",
    ],
    [
      "an unknown role",
      admin,
      { operatorId: "opA", email: "a@x.test", role: "root" },
      "UNKNOWN_ROLE",
    ],
    ["a bad email", admin, { operatorId: "opA", email: "nope", role: "officer" }, "INVALID_EMAIL"],
  ])("rejects %s", async (_n, caller, input, reason) => {
    const r = await inviteStaff(world.ports, caller as Caller, input);
    expect(r).toMatchObject({ ok: false, error: { reason } });
    expect(world.w.invites.size).toBe(0);
    expect(world.w.mails).toHaveLength(0);
    expect(world.w.audit).toHaveLength(0);
  });

  it("refuses a second open invite for the same email, but allows one after expiry", async () => {
    const input = { operatorId: "opA", email: "a@x.test", role: "officer" };
    expect((await inviteStaff(world.ports, admin, input)).ok).toBe(true);
    expect(await inviteStaff(world.ports, admin, input)).toMatchObject({
      error: { reason: "INVITE_PENDING" },
    });
    world.w.time = T0 + INVITE_TTL_MS + 1;
    expect((await inviteStaff(world.ports, admin, input)).ok).toBe(true);
  });

  it("needs a second factor when MFA is enforced", async () => {
    const strict = makeWorld({ requireMfa: true });
    const noMfa = { ...admin, secondFactor: false };
    expect(
      await inviteStaff(strict.ports, noMfa, {
        operatorId: "opA",
        email: "a@x.test",
        role: "officer",
      }),
    ).toMatchObject({
      error: { reason: "MFA_REQUIRED" },
    });
    expect(
      (
        await inviteStaff(strict.ports, admin, {
          operatorId: "opA",
          email: "a@x.test",
          role: "officer",
        })
      ).ok,
    ).toBe(true);
  });
});

describe("revokeInvite", () => {
  it("revokes an open invite the caller could have sent, and nobody else's", async () => {
    const { w, ports } = makeWorld();
    const r = await inviteStaff(ports, admin, {
      operatorId: "opA",
      email: "a@x.test",
      role: "viewer",
    });
    if (!r.ok) throw new Error("setup");
    expect(await revokeInvite(ports, supervisor, { inviteId: r.invite.id })).toMatchObject({
      error: { reason: "ROLE_NOT_ASSIGNABLE" },
    });
    expect((await revokeInvite(ports, admin, { inviteId: r.invite.id })).ok).toBe(true);
    expect(w.invites.get(r.invite.id)?.status).toBe("revoked");
    expect(await revokeInvite(ports, admin, { inviteId: r.invite.id })).toMatchObject({
      error: { reason: "INVITE_NOT_PENDING" },
    });
    expect(await revokeInvite(ports, admin, { inviteId: "nope" })).toMatchObject({
      error: { reason: "INVITE_NOT_FOUND" },
    });
  });
});

describe("acceptInvite", () => {
  const invitee = (over: Partial<Caller> = {}): Caller => ({
    uid: "new1",
    email: "New@Example.com",
    emailVerified: true,
    ...over,
  });
  let world: ReturnType<typeof makeWorld>;
  let inviteId: string;
  beforeEach(async () => {
    world = makeWorld();
    const r = await inviteStaff(world.ports, admin, {
      operatorId: "opA",
      email: "new@example.com",
      role: "officer",
    });
    if (!r.ok) throw new Error("setup");
    inviteId = r.invite.id;
  });

  it("creates the staff record, sets claims, consumes the invite and audits", async () => {
    const r = await acceptInvite(world.ports, invitee(), { inviteId });
    expect(r).toEqual({ ok: true, claims: { operatorId: "opA", role: "officer" } });
    expect(world.w.claims.get("new1")).toEqual({ operatorId: "opA", role: "officer" });
    expect(world.w.staff.get("new1")).toMatchObject({
      status: "active",
      operatorId: "opA",
      role: "officer",
    });
    expect(world.w.invites.get(inviteId)).toMatchObject({ status: "accepted", acceptedBy: "new1" });
    expect(world.w.audit.at(-1)).toMatchObject({ action: "staff.accept", targetUid: "new1" });
  });

  it("is idempotent for the same user and re-applies the claims", async () => {
    await acceptInvite(world.ports, invitee(), { inviteId });
    world.w.claims.delete("new1");
    const again = await acceptInvite(world.ports, invitee(), { inviteId });
    expect(again.ok).toBe(true);
    expect(world.w.claims.get("new1")).toEqual({ operatorId: "opA", role: "officer" });
    expect(world.w.audit.filter((a) => a.action === "staff.accept")).toHaveLength(1);
  });

  it.each([
    ["a different user, same email", invitee({ uid: "new2" }), "INVITE_NOT_PENDING"],
    ["an unverified email", invitee({ emailVerified: false }), "EMAIL_NOT_VERIFIED"],
    ["someone else's email", invitee({ email: "other@example.com" }), "INVITE_NOT_FOUND"],
    ["no email", invitee({ email: undefined }), "EMAIL_NOT_VERIFIED"],
  ])("rejects %s", async (_n, caller, reason) => {
    if (reason === "INVITE_NOT_PENDING") await acceptInvite(world.ports, invitee(), { inviteId });
    expect(await acceptInvite(world.ports, caller, { inviteId })).toMatchObject({
      ok: false,
      error: { reason },
    });
    if (reason !== "INVITE_NOT_PENDING") expect(world.w.claims.size).toBe(0);
  });

  it("rejects an unknown invite with the same answer as someone else's", async () => {
    expect(await acceptInvite(world.ports, invitee(), { inviteId: "ghost" })).toMatchObject({
      error: { reason: "INVITE_NOT_FOUND" },
    });
  });

  it("expires strictly after the expiry instant", async () => {
    world.w.time = T0 + INVITE_TTL_MS;
    expect((await acceptInvite(world.ports, invitee(), { inviteId })).ok).toBe(true);
    const r = await inviteStaff(world.ports, admin, {
      operatorId: "opA",
      email: "late@example.com",
      role: "officer",
    });
    if (!r.ok) throw new Error("setup");
    world.w.time = T0 + INVITE_TTL_MS * 2 + 1;
    expect(
      await acceptInvite(world.ports, invitee({ uid: "n3", email: "late@example.com" }), {
        inviteId: r.invite.id,
      }),
    ).toMatchObject({
      error: { reason: "INVITE_EXPIRED" },
    });
  });

  it("refuses a revoked invite", async () => {
    await revokeInvite(world.ports, admin, { inviteId });
    expect(await acceptInvite(world.ports, invitee(), { inviteId })).toMatchObject({
      error: { reason: "INVITE_NOT_PENDING" },
    });
  });

  it("one operator per user: an active staff member cannot accept another invite", async () => {
    world.addStaff("new1", "viewer", "opB");
    expect(await acceptInvite(world.ports, invitee(), { inviteId })).toMatchObject({
      error: { reason: "ALREADY_STAFF" },
    });
    expect(world.w.invites.get(inviteId)?.status).toBe("pending");
  });

  it("a deactivated member can be re-invited", async () => {
    world.addStaff("new1", "viewer", "opB", "disabled");
    expect((await acceptInvite(world.ports, invitee(), { inviteId })).ok).toBe(true);
    expect(world.w.staff.get("new1")).toMatchObject({
      operatorId: "opA",
      role: "officer",
      status: "active",
    });
  });
});

describe("changeRole", () => {
  let world: ReturnType<typeof makeWorld>;
  beforeEach(() => {
    world = makeWorld();
    world.addStaff("adm1", "admin");
    world.addStaff("sup1", "supervisor");
    world.addStaff("off1", "officer");
  });

  it("changes the role, then claims, revokes sessions and audits with the reason", async () => {
    const r = await changeRole(world.ports, admin, {
      uid: "sup1",
      role: "finance",
      reason: " moved to accounts ",
    });
    expect(r.ok).toBe(true);
    expect(world.w.claims.get("sup1")).toEqual({ operatorId: "opA", role: "finance" });
    expect(world.w.calls).toEqual(["claims:sup1", "revoke:sup1"]);
    expect(world.w.audit.at(-1)).toMatchObject({
      action: "staff.roleChange",
      details: { from: "supervisor", to: "finance" },
      reason: "moved to accounts",
    });
  });

  it.each([
    ["without a reason", admin, { uid: "off1", role: "viewer", reason: "  " }, "REASON_REQUIRED"],
    ["an unknown role", admin, { uid: "off1", role: "root", reason: "x" }, "UNKNOWN_ROLE"],
    [
      "a supervisor changing a role",
      supervisor,
      { uid: "off1", role: "viewer", reason: "x" },
      "ROLE_NOT_ASSIGNABLE",
    ],
    ["changing own role", admin, { uid: "adm1", role: "viewer", reason: "x" }, "SELF_CHANGE"],
    ["an unknown member", admin, { uid: "ghost", role: "viewer", reason: "x" }, "STAFF_NOT_FOUND"],
    [
      "another operator's admin",
      { ...admin, operatorId: "opB" },
      { uid: "off1", role: "viewer", reason: "x" },
      "OTHER_TENANT",
    ],
  ])("rejects %s", async (_n, caller, input, reason) => {
    expect(await changeRole(world.ports, caller, input)).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(world.w.claims.size).toBe(0);
    expect(world.w.audit).toHaveLength(0);
  });

  it("a retry with the same role finishes a change whose claim sync failed", async () => {
    // First attempt: the record is saved, then the claims call fails.
    const failing = {
      ...world.ports,
      directory: {
        ...world.ports.directory,
        setStaffClaims: async () => {
          throw new Error("auth down");
        },
      },
    };
    await expect(
      changeRole(failing, admin, { uid: "sup1", role: "finance", reason: "move" }),
    ).rejects.toThrow("auth down");
    expect(world.w.staff.get("sup1")?.role).toBe("finance");
    expect(world.w.claims.has("sup1")).toBe(false);
    // Retry with the same request: claims and sessions are reconciled from the stored record.
    expect(
      (await changeRole(world.ports, admin, { uid: "sup1", role: "finance", reason: "retry" })).ok,
    ).toBe(true);
    expect(world.w.claims.get("sup1")).toEqual({ operatorId: "opA", role: "finance" });
    expect(world.w.revoked).toContain("sup1");
  });

  it("a deactivation that lands between the read and the write wins: no claims are restored", async () => {
    world.w.beforeChange = () => {
      const s = world.w.staff.get("off1")!;
      world.w.staff.set("off1", { ...s, status: "disabled" });
      world.w.claims.set("off1", null);
    };
    expect(
      await changeRole(world.ports, admin, { uid: "off1", role: "viewer", reason: "x" }),
    ).toMatchObject({
      ok: false,
      error: { reason: "STAFF_NOT_FOUND" },
    });
    expect(world.w.claims.get("off1")).toBeNull();
    expect(world.w.staff.get("off1")).toMatchObject({ status: "disabled", role: "officer" });
  });

  it("never demotes the last active admin", async () => {
    world.addStaff("adm2", "admin");
    const other: Caller = { uid: "adm2", operatorId: "opA", role: "admin", secondFactor: true };
    expect(
      (await changeRole(world.ports, other, { uid: "adm1", role: "viewer", reason: "x" })).ok,
    ).toBe(true);
    world.addStaff("adm3", "supervisor");
    // adm2 is now the only admin; a stale admin token (adm1, demoted) cannot demote them either.
    expect(
      await changeRole(world.ports, admin, { uid: "adm2", role: "viewer", reason: "x" }),
    ).toMatchObject({
      error: { reason: "LAST_ADMIN" },
    });
  });
});

describe("deactivateStaff", () => {
  let world: ReturnType<typeof makeWorld>;
  beforeEach(() => {
    world = makeWorld();
    world.addStaff("adm1", "admin");
    world.addStaff("sup1", "supervisor");
    world.addStaff("sup2", "supervisor");
    world.addStaff("off1", "officer");
  });

  it("disables the member, clears all claims, revokes sessions and audits", async () => {
    const r = await deactivateStaff(world.ports, supervisor, {
      uid: "off1",
      reason: "left the council",
    });
    expect(r.ok).toBe(true);
    expect(world.w.staff.get("off1")?.status).toBe("disabled");
    expect(world.w.claims.get("off1")).toBeNull();
    expect(world.w.revoked).toEqual(["off1"]);
    expect(world.w.audit.at(-1)).toMatchObject({
      action: "staff.deactivate",
      reason: "left the council",
    });
  });

  it.each([
    ["a supervisor deactivating a supervisor", supervisor, "sup2", "ROLE_NOT_MANAGEABLE"],
    ["a supervisor deactivating an admin", supervisor, "adm1", "ROLE_NOT_MANAGEABLE"],
    ["deactivating yourself", admin, "adm1", "SELF_CHANGE"],
    ["another operator's admin", { ...admin, operatorId: "opB" }, "off1", "OTHER_TENANT"],
  ])("rejects %s", async (_n, caller, uid, reason) => {
    expect(await deactivateStaff(world.ports, caller, { uid, reason: "x" })).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(world.w.claims.size).toBe(0);
    expect(world.w.staff.get(uid)?.status).toBe("active");
  });

  it("requires a reason", async () => {
    expect(await deactivateStaff(world.ports, admin, { uid: "off1", reason: "" })).toMatchObject({
      error: { reason: "REASON_REQUIRED" },
    });
  });

  it("never removes the last active admin", async () => {
    world.addStaff("adm2", "admin");
    const other: Caller = { uid: "adm2", operatorId: "opA", role: "admin", secondFactor: true };
    expect((await deactivateStaff(world.ports, other, { uid: "adm1", reason: "x" })).ok).toBe(true);
    expect(await deactivateStaff(world.ports, admin, { uid: "adm2", reason: "x" })).toMatchObject({
      error: { reason: "LAST_ADMIN" },
    });
  });

  it("a retry on an already-disabled member still clears claims and revokes sessions", async () => {
    world.addStaff("off2", "officer", "opA", "disabled");
    world.w.claims.set("off2", { operatorId: "opA", role: "officer" });
    expect((await deactivateStaff(world.ports, admin, { uid: "off2", reason: "retry" })).ok).toBe(
      true,
    );
    expect(world.w.claims.get("off2")).toBeNull();
    expect(world.w.revoked).toContain("off2");
  });
});
