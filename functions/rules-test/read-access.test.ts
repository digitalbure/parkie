import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, query, where } from "firebase/firestore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  OP_A,
  OP_B,
  OP_NO_ENTITLEMENTS,
  OP_NO_MODULES,
  PLATFORM_ROLES,
  STAFF_ROLES,
  createEnv,
  db,
  seedGlobal,
  seedOperator,
  staffUid,
  type Actor,
  type StaffRole,
} from "./support";

let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await createEnv();
  await env.clearFirestore();
  await seedGlobal(env);
  await seedOperator(env, OP_A, { advancedEnforcement: true, rfid: true });
  await seedOperator(env, OP_B, { advancedEnforcement: true, rfid: true });
  await seedOperator(env, OP_NO_MODULES, { advancedEnforcement: false, rfid: false });
  await seedOperator(env, OP_NO_ENTITLEMENTS, null);
});

afterAll(async () => {
  await env.cleanup();
});

/**
 * Every kind of actor that might try to read operator `op`'s documents:
 * anonymous, drivers, all platform roles, the operator's own staff by role (plus a second officer),
 * and staff of a DIFFERENT operator by role.
 */
function actorsFor(op: string): Record<string, Actor> {
  const other = op === OP_A ? OP_B : OP_A;
  const actors: Record<string, Actor> = {
    anon: { kind: "anon" },
    driver1: { kind: "driver", uid: "driver1" },
    driver2: { kind: "driver", uid: "driver2" },
    officer2: { kind: "staff", operatorId: op, role: "officer", uid: staffUid(op, "officer", 2) },
  };
  for (const r of PLATFORM_ROLES) actors[`platform:${r}`] = { kind: "platform", role: r };
  for (const role of STAFF_ROLES) {
    actors[role] = { kind: "staff", operatorId: op, role, uid: staffUid(op, role) };
    actors[`other-tenant:${role}`] = {
      kind: "staff",
      operatorId: other,
      role,
      uid: staffUid(other, role),
    };
  }
  return actors;
}

interface ReadCase {
  /** Collection and the id (given the operator) of the fixture document to read. */
  path: (op: string) => string;
  /** Actor names allowed to read it; everyone else must be refused. */
  allow: (op: string) => string[];
  note?: string;
}

const ANY_SIGNED_IN = (op: string) => Object.keys(actorsFor(op)).filter((a) => a !== "anon");
const ANY_STAFF_OF_ANY_TENANT = (op: string) =>
  Object.keys(actorsFor(op)).filter(
    (a) =>
      a === "officer2" ||
      (STAFF_ROLES as readonly string[]).includes(a.replace("other-tenant:", "")),
  );
const roles =
  (...r: StaffRole[]) =>
  () => [...r, ...(r.includes("officer") ? ["officer2"] : [])];

const READS: Record<string, ReadCase> = {
  "operators (fees, settlement): admin, finance": {
    path: (op) => `operators/${op}`,
    allow: roles("admin", "finance"),
  },
  "operatorProfiles (public projection): any signed-in user": {
    path: (op) => `operatorProfiles/${op}`,
    allow: ANY_SIGNED_IN,
  },
  "carParks published: any signed-in user": {
    path: (op) => `carParks/${op}-pub`,
    allow: ANY_SIGNED_IN,
  },
  "carParks unpublished: the operator's staff, any role": {
    path: (op) => `carParks/${op}-priv`,
    allow: roles(...STAFF_ROLES),
  },
  "zones published: any signed-in user": {
    path: (op) => `zones/${op}-pub`,
    allow: ANY_SIGNED_IN,
  },
  "zones unpublished: the operator's staff, any role": {
    path: (op) => `zones/${op}-priv`,
    allow: roles(...STAFF_ROLES),
  },
  "rateTables: admin, supervisor, officer, viewer": {
    path: (op) => `rateTables/${op}-rt`,
    allow: roles("admin", "supervisor", "officer", "viewer"),
  },
  "policies: admin, supervisor, officer": {
    path: (op) => `policies/${op}-pol`,
    allow: roles("admin", "supervisor", "officer"),
  },
  "permits: admin, supervisor, officer": {
    path: (op) => `permits/${op}-pm`,
    allow: roles("admin", "supervisor", "officer"),
  },
  "staff doc: that person, plus admin/supervisor": {
    path: (op) => `staff/${staffUid(op, "officer")}`,
    allow: () => ["officer", "admin", "supervisor"],
  },
  "devices: the officer it belongs to, plus admin/supervisor": {
    path: (op) => `devices/${op}-dev`,
    allow: () => ["officer", "admin", "supervisor"],
  },
  "plans: any operator staff (any tenant)": {
    path: () => "plans/professional",
    allow: ANY_STAFF_OF_ANY_TENANT,
  },
  "subscriptions: admin, finance": {
    path: (op) => `subscriptions/${op}`,
    allow: roles("admin", "finance"),
  },
  "entitlements: the operator's staff, any role": {
    path: (op) => `entitlements/${op}`,
    allow: roles(...STAFF_ROLES),
  },
  "sessions (owned): the driver + admin, supervisor, officer, finance": {
    path: (op) => `sessions/${op}-s1`,
    allow: () => ["driver1", ...roles("admin", "supervisor", "officer", "finance")()],
  },
  "sessions (unregistered plate, no owner): staff only": {
    path: (op) => `sessions/${op}-unowned`,
    allow: roles("admin", "supervisor", "officer", "finance"),
  },
  "sessions (visitor paid for an unregistered plate): the payer + staff": {
    path: (op) => `sessions/${op}-visitor`,
    allow: () => ["driver2", ...roles("admin", "supervisor", "officer", "finance")()],
  },
  "sessions (paid for someone else's registered car): the payer, not a stranger": {
    path: (op) => `sessions/${op}-paid-for`,
    allow: () => ["driver2", ...roles("admin", "supervisor", "officer", "finance")()],
  },
  "payments: the driver + admin, supervisor, finance": {
    path: (op) => `payments/${op}-p1`,
    allow: () => ["driver1", ...roles("admin", "supervisor", "finance")()],
  },
  "delayedBookings (module on): admin, supervisor, officer": {
    path: (op) => `delayedBookings/${op}-db1`,
    allow: roles("admin", "supervisor", "officer"),
  },
  "notices (owned): the driver + admin, supervisor, officer, finance": {
    path: (op) => `notices/${op}-n1`,
    allow: () => ["driver1", ...roles("admin", "supervisor", "officer", "finance")()],
  },
  "notices (unregistered plate, no owner): staff only": {
    path: (op) => `notices/${op}-unowned`,
    allow: roles("admin", "supervisor", "officer", "finance"),
  },
  "disputes: the driver + admin, supervisor": {
    path: (op) => `disputes/${op}-d1`,
    allow: () => ["driver1", ...roles("admin", "supervisor")()],
  },
  "warnings: the driver + admin, supervisor, officer": {
    path: (op) => `warnings/${op}-w1`,
    allow: () => ["driver1", ...roles("admin", "supervisor", "officer")()],
  },
  "noticePayments: the driver who paid + admin, supervisor, finance (not the plate's owner)": {
    path: (op) => `noticePayments/${op}-np1`,
    allow: () => ["driver2", ...roles("admin", "supervisor", "finance")()],
  },
  "refunds: the driver who asked + admin, finance": {
    path: (op) => `refunds/${op}-rf1`,
    allow: () => ["driver1", ...roles("admin", "finance")()],
  },
  "noticeKeys (server bookkeeping): nobody": {
    path: (op) => `noticeKeys/${op}-k1`,
    allow: () => [],
  },
  "noticeCounters (server bookkeeping): nobody": {
    path: (op) => `noticeCounters/${op}-2026`,
    allow: () => [],
  },
  "plateOffenceMarks (server bookkeeping): nobody": {
    path: (op) => `plateOffenceMarks/${op}-LT1234`,
    allow: () => [],
  },
  "settlements: admin, finance": {
    path: (op) => `settlements/${op}-st1`,
    allow: roles("admin", "finance"),
  },
  "dashboardStats: admin, supervisor, finance, viewer": {
    path: (op) => `dashboardStats/${op}-ds1`,
    allow: roles("admin", "supervisor", "finance", "viewer"),
  },
  "auditLog: admin": { path: (op) => `auditLog/${op}-al1`, allow: roles("admin") },
  "tags (rfid module on): admin, supervisor, officer": {
    path: (op) => `tags/${op}-t1`,
    allow: roles("admin", "supervisor", "officer"),
  },
  "scans: the officer who made it + admin, supervisor": {
    path: (op) => `scans/${op}-sc1`,
    allow: () => ["officer", "admin", "supervisor"],
  },
  "bookingRequests: the officer who made it + admin, supervisor": {
    path: (op) => `bookingRequests/${op}-br1`,
    allow: () => ["officer", "admin", "supervisor"],
  },
};

describe.each([OP_A, OP_B])("reading %s's documents", (op) => {
  const actors = actorsFor(op);
  for (const [title, rc] of Object.entries(READS)) {
    describe(title, () => {
      const allowed = new Set(rc.allow(op));
      it.each(Object.keys(actors).map((name) => [name, allowed.has(name)] as const))(
        "%s -> allowed=%s",
        async (name, isAllowed) => {
          const ref = doc(db(env, actors[name] as Actor), rc.path(op));
          if (isAllowed) await assertSucceeds(getDoc(ref));
          else await assertFails(getDoc(ref));
        },
      );
    });
  }
});

describe("public data is readable across tenants, private data is not", () => {
  it("a driver and another tenant's staff can see an operator's public profile", async () => {
    await assertSucceeds(
      getDoc(doc(db(env, { kind: "driver", uid: "driver1" }), `operatorProfiles/${OP_A}`)),
    );
    const bAdmin: Actor = {
      kind: "staff",
      operatorId: OP_B,
      role: "admin",
      uid: staffUid(OP_B, "admin"),
    };
    await assertSucceeds(getDoc(doc(db(env, bAdmin), `operatorProfiles/${OP_A}`)));
  });

  it("a suspended operator's profile is hidden from drivers but visible to its own staff", async () => {
    const driver: Actor = { kind: "driver", uid: "driver1" };
    await assertFails(getDoc(doc(db(env, driver), "operatorProfiles/opSuspended")));
    const staff: Actor = { kind: "staff", operatorId: "opSuspended", role: "viewer", uid: "v1" };
    await assertSucceeds(getDoc(doc(db(env, staff), "operatorProfiles/opSuspended")));
  });

  it("the other tenant's admin cannot read the private operator record", async () => {
    const bAdmin: Actor = {
      kind: "staff",
      operatorId: OP_B,
      role: "admin",
      uid: staffUid(OP_B, "admin"),
    };
    await assertFails(getDoc(doc(db(env, bAdmin), `operators/${OP_A}`)));
  });
});

describe("module gating (entitlements are checked in rules, not just hidden in the UI)", () => {
  const MODULE_DOCS = (op: string) => [`delayedBookings/${op}-db1`, `tags/${op}-t1`];
  const manager = (op: string, role: StaffRole): Actor => ({
    kind: "staff",
    operatorId: op,
    role,
    uid: staffUid(op, role),
  });

  it.each(
    [OP_NO_MODULES, OP_NO_ENTITLEMENTS].flatMap((op) =>
      (["admin", "supervisor", "officer"] as const).flatMap((role) =>
        MODULE_DOCS(op).map((path) => [op, role, path] as const),
      ),
    ),
  )(
    "%s %s cannot read %s while the module is off or the entitlements record is missing",
    async (op, role, path) => {
      await assertFails(getDoc(doc(db(env, manager(op, role)), path)));
    },
  );

  it("the same roles can read them once the module is on", async () => {
    for (const path of MODULE_DOCS(OP_A)) {
      await assertSucceeds(getDoc(doc(db(env, manager(OP_A, "officer")), path)));
    }
  });

  it("module-off operators still read their ungated records", async () => {
    await assertSucceeds(
      getDoc(doc(db(env, manager(OP_NO_MODULES, "officer")), `sessions/${OP_NO_MODULES}-s1`)),
    );
    await assertSucceeds(
      getDoc(doc(db(env, manager(OP_NO_MODULES, "admin")), `entitlements/${OP_NO_MODULES}`)),
    );
  });
});

describe("list queries: the tenant filter is mandatory and cannot be widened", () => {
  const officerA: Actor = {
    kind: "staff",
    operatorId: OP_A,
    role: "officer",
    uid: staffUid(OP_A, "officer"),
  };
  const adminB: Actor = {
    kind: "staff",
    operatorId: OP_B,
    role: "admin",
    uid: staffUid(OP_B, "admin"),
  };
  const driver1: Actor = { kind: "driver", uid: "driver1" };

  it("staff can list their own operator's records when filtering by operatorId", async () => {
    const q = query(collection(db(env, officerA), "sessions"), where("operatorId", "==", OP_A));
    const snap = await assertSucceeds(getDocs(q));
    expect(snap.docs.map((d) => d.id).sort()).toEqual(
      ["paid-for", "s1", "unowned", "visitor"].map((id) => `${OP_A}-${id}`),
    );
  });

  it("staff cannot list a collection without the operatorId filter", async () => {
    await assertFails(getDocs(collection(db(env, officerA), "sessions")));
  });

  it("staff cannot list another operator's records, even with the right filter for that operator", async () => {
    await assertFails(
      getDocs(query(collection(db(env, officerA), "sessions"), where("operatorId", "==", OP_B))),
    );
    await assertFails(
      getDocs(query(collection(db(env, adminB), "notices"), where("operatorId", "==", OP_A))),
    );
  });

  it("a driver can list only their own records, and only with the ownerUserId filter", async () => {
    const own = query(
      collection(db(env, driver1), "sessions"),
      where("ownerUserId", "==", "driver1"),
    );
    const snap = await assertSucceeds(getDocs(own));
    // driver1 owns one session at each seeded operator, and nothing else is returned.
    const expected = [OP_A, OP_B, OP_NO_MODULES, OP_NO_ENTITLEMENTS].map((o) => `${o}-s1`).sort();
    expect(snap.docs.map((d) => d.id).sort()).toEqual(expected);
    await assertFails(getDocs(collection(db(env, driver1), "sessions")));
    await assertFails(
      getDocs(
        query(collection(db(env, driver1), "sessions"), where("ownerUserId", "==", "driver2")),
      ),
    );
  });

  it("a driver can list the sessions they paid for, with the payerUid filter only", async () => {
    const driver2 = db(env, { kind: "driver", uid: "driver2" });
    const paid = query(collection(driver2, "sessions"), where("payerUid", "==", "driver2"));
    const snap = await assertSucceeds(getDocs(paid));
    const expected = [OP_A, OP_B, OP_NO_MODULES, OP_NO_ENTITLEMENTS]
      .flatMap((o) => [`${o}-visitor`, `${o}-paid-for`])
      .sort();
    expect(snap.docs.map((d) => d.id).sort()).toEqual(expected);
    await assertFails(
      getDocs(query(collection(driver2, "sessions"), where("payerUid", "==", "driver1"))),
    );
    await assertFails(getDocs(collection(driver2, "sessions")));
  });

  it("a driver cannot list notices by operator to see other people's", async () => {
    await assertFails(
      getDocs(query(collection(db(env, driver1), "notices"), where("operatorId", "==", OP_A))),
    );
  });

  it("zones: listing published ones is fine, listing everything is not", async () => {
    const published = query(collection(db(env, driver1), "zones"), where("published", "==", true));
    await assertSucceeds(getDocs(published));
    await assertFails(getDocs(collection(db(env, driver1), "zones")));
  });

  it("platform staff cannot list tenant data at all", async () => {
    const ops: Actor = { kind: "platform", role: "ops" };
    await assertFails(
      getDocs(query(collection(db(env, ops), "sessions"), where("operatorId", "==", OP_A))),
    );
    await assertFails(getDocs(collection(db(env, ops), "operators")));
  });
});

describe("collections that are not modelled are closed", () => {
  it.each(["somethingNew", "admin", "config"])(
    "%s: nobody reads it, not even an admin",
    async (name) => {
      const admin: Actor = {
        kind: "staff",
        operatorId: OP_A,
        role: "admin",
        uid: staffUid(OP_A, "admin"),
      };
      await assertFails(getDoc(doc(db(env, admin), `${name}/x`)));
    },
  );
});
