import { describe, expect, it } from "vitest";
import {
  assignableRoles,
  canInvite,
  canManage,
  leavesNoAdmin,
  looksLikeEmail,
  mfaSatisfied,
  normaliseEmail,
  staffClaimsOf,
} from "./policy";
import { OPERATOR_ROLES, type Caller, type OperatorRole } from "./types";

const staff = (role: string, operatorId = "opA", uid = "u1"): Caller => ({ uid, operatorId, role });
const target = (role: OperatorRole, operatorId = "opA", uid = "t1") => ({ uid, operatorId, role });

describe("assignable roles", () => {
  it.each<[OperatorRole, readonly OperatorRole[]]>([
    ["admin", OPERATOR_ROLES],
    ["supervisor", ["officer"]],
    ["officer", []],
    ["finance", []],
    ["viewer", []],
  ])("%s may grant %j", (role, granted) => {
    expect(assignableRoles(role)).toEqual(granted);
  });
});

describe("claims parsing", () => {
  it.each([
    ["valid", { uid: "u", operatorId: "opA", role: "officer" }, true],
    ["unknown role", { uid: "u", operatorId: "opA", role: "root" }, false],
    ["no operator", { uid: "u", role: "admin" }, false],
    ["empty operator", { uid: "u", operatorId: "", role: "admin" }, false],
    ["platform only", { uid: "u", platformRole: "ops" }, false],
  ])("%s", (_n, caller, ok) => {
    expect(staffClaimsOf(caller as Caller) !== undefined).toBe(ok);
  });
});

describe("who can invite", () => {
  const cases: [string, Caller, string, OperatorRole, boolean][] = [
    ...OPERATOR_ROLES.map((r): [string, Caller, string, OperatorRole, boolean] => [
      `admin invites ${r}`,
      staff("admin"),
      "opA",
      r,
      true,
    ]),
    ["supervisor invites officer", staff("supervisor"), "opA", "officer", true],
    ["supervisor invites viewer", staff("supervisor"), "opA", "viewer", false],
    ["supervisor invites admin", staff("supervisor"), "opA", "admin", false],
    ["officer invites officer", staff("officer"), "opA", "officer", false],
    ["finance invites viewer", staff("finance"), "opA", "viewer", false],
    ["admin of another operator", staff("admin", "opB"), "opA", "officer", false],
    ["platform ops invites admin", { uid: "p", platformRole: "ops" }, "opA", "admin", true],
    [
      "platform super admin invites admin",
      { uid: "p", platformRole: "superAdmin" },
      "opA",
      "admin",
      true,
    ],
    ["platform ops invites officer", { uid: "p", platformRole: "ops" }, "opA", "officer", false],
    [
      "platform support invites admin",
      { uid: "p", platformRole: "support" },
      "opA",
      "admin",
      false,
    ],
    [
      "platform auditor invites admin",
      { uid: "p", platformRole: "auditor" },
      "opA",
      "admin",
      false,
    ],
    ["a driver", { uid: "d" }, "opA", "officer", false],
    ["a bogus role claim", staff("root"), "opA", "officer", false],
  ];
  it.each(cases)("%s -> %s", (_n, caller, op, role, allowed) => {
    expect(canInvite(caller, op, role).allowed).toBe(allowed);
  });
});

describe("who can manage whom", () => {
  const cases: [
    string,
    Caller,
    ReturnType<typeof target>,
    OperatorRole | undefined,
    boolean,
    string?,
  ][] = [
    ["admin demotes supervisor", staff("admin"), target("supervisor"), "officer", true],
    ["admin deactivates finance", staff("admin"), target("finance"), undefined, true],
    ["admin promotes officer to admin", staff("admin"), target("officer"), "admin", true],
    ["supervisor deactivates officer", staff("supervisor"), target("officer"), undefined, true],
    [
      "supervisor changes an officer's role",
      staff("supervisor"),
      target("officer"),
      "viewer",
      false,
      "ROLE_NOT_ASSIGNABLE",
    ],
    [
      "supervisor deactivates a supervisor",
      staff("supervisor"),
      target("supervisor"),
      undefined,
      false,
      "ROLE_NOT_MANAGEABLE",
    ],
    [
      "supervisor deactivates an admin",
      staff("supervisor"),
      target("admin"),
      undefined,
      false,
      "ROLE_NOT_MANAGEABLE",
    ],
    [
      "officer deactivates officer",
      staff("officer"),
      target("officer"),
      undefined,
      false,
      "ROLE_NOT_MANAGEABLE",
    ],
    [
      "other tenant admin",
      staff("admin", "opB"),
      target("officer"),
      undefined,
      false,
      "OTHER_TENANT",
    ],
    [
      "admin changes own role",
      staff("admin", "opA", "same"),
      target("admin", "opA", "same"),
      "viewer",
      false,
      "SELF_CHANGE",
    ],
    [
      "platform ops",
      { uid: "p", platformRole: "ops" },
      target("officer"),
      undefined,
      false,
      "NOT_STAFF",
    ],
  ];
  it.each(cases)("%s", (_n, caller, tgt, newRole, allowed, reason) => {
    const d = canManage(caller, tgt, newRole);
    expect(d.allowed).toBe(allowed);
    if (!d.allowed && reason) expect(d.reason).toBe(reason);
  });
});

describe("last admin guard", () => {
  it.each<[OperatorRole, OperatorRole | undefined, number, boolean]>([
    ["admin", "viewer", 1, true],
    ["admin", undefined, 1, true],
    ["admin", "viewer", 2, false],
    ["admin", "admin", 1, false],
    ["supervisor", "officer", 1, false],
  ])("%s -> %s with %d active admin(s): blocked=%s", (role, next, admins, blocked) => {
    expect(leavesNoAdmin({ role }, next, admins)).toBe(blocked);
  });
});

describe("helpers", () => {
  it("MFA is only needed when enforced", () => {
    expect(mfaSatisfied({ uid: "u" }, false)).toBe(true);
    expect(mfaSatisfied({ uid: "u" }, true)).toBe(false);
    expect(mfaSatisfied({ uid: "u", secondFactor: true }, true)).toBe(true);
  });
  it("normalises and checks emails", () => {
    expect(normaliseEmail("  Jo@Example.COM ")).toBe("jo@example.com");
    expect(looksLikeEmail("jo@example.com")).toBe(true);
    expect(looksLikeEmail("jo@example")).toBe(false);
    expect(looksLikeEmail("jo example@x.com")).toBe(false);
  });
});
