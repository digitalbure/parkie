import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { deleteDoc, doc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import {
  OP_A,
  OP_B,
  OP_NO_MODULES,
  OP_READ_ONLY,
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
});

beforeEach(async () => {
  await env.clearFirestore();
  await seedGlobal(env);
  await seedOperator(env, OP_A, { advancedEnforcement: true, rfid: true });
  await seedOperator(env, OP_B, { advancedEnforcement: true, rfid: true });
  await seedOperator(env, OP_NO_MODULES, { advancedEnforcement: false, rfid: false });
  // Non-payment grace has passed: admin is read-only, but modules stay on.
  await seedOperator(
    env,
    OP_READ_ONLY,
    { advancedEnforcement: true, rfid: true },
    { adminReadOnly: true },
  );
});

afterAll(async () => {
  await env.cleanup();
});

const staff = (op: string, role: StaffRole, n = 1): Actor => ({
  kind: "staff",
  operatorId: op,
  role,
  uid: staffUid(op, role, n),
});

const ALL_ACTORS: Record<string, Actor> = {
  anon: { kind: "anon" },
  driver1: { kind: "driver", uid: "driver1" },
  driver2: { kind: "driver", uid: "driver2" },
  ...Object.fromEntries(
    PLATFORM_ROLES.map((r) => [`platform:${r}`, { kind: "platform", role: r } as Actor]),
  ),
  ...Object.fromEntries(STAFF_ROLES.map((r) => [`${OP_A}:${r}`, staff(OP_A, r)])),
  ...Object.fromEntries(STAFF_ROLES.map((r) => [`${OP_B}:${r}`, staff(OP_B, r)])),
};

/** Every collection the rules know about, with a fixture id owned by OP_A / driver1. */
const COLLECTIONS: [string, string][] = [
  ["operators", OP_A],
  ["operatorProfiles", OP_A],
  ["carParks", `${OP_A}-pub`],
  ["zones", `${OP_A}-pub`],
  ["rateTables", `${OP_A}-rt`],
  ["policies", `${OP_A}-pol`],
  ["permits", `${OP_A}-pm`],
  ["staff", staffUid(OP_A, "officer")],
  ["devices", `${OP_A}-dev`],
  ["plans", "professional"],
  ["subscriptions", OP_A],
  ["entitlements", OP_A],
  ["sessions", `${OP_A}-s1`],
  ["payments", `${OP_A}-p1`],
  ["delayedBookings", `${OP_A}-db1`],
  ["notices", `${OP_A}-n1`],
  ["disputes", `${OP_A}-d1`],
  ["warnings", `${OP_A}-w1`],
  ["noticePayments", `${OP_A}-np1`],
  ["refunds", `${OP_A}-rf1`],
  ["noticeKeys", `${OP_A}-k1`],
  ["noticeCounters", `${OP_A}-2026`],
  ["plateOffenceMarks", `${OP_A}-LT1234`],
  ["settlements", `${OP_A}-st1`],
  ["dashboardStats", `${OP_A}-ds1`],
  ["auditLog", `${OP_A}-al1`],
  ["tags", `${OP_A}-t1`],
  ["vehicles", "LT1234"],
  ["users", "driver1"],
  ["scans", `${OP_A}-sc1`],
  ["bookingRequests", `${OP_A}-br1`],
  ["notModelledYet", "x"],
];

describe("clients never write money, enforcement, identity, config or entitlements", () => {
  // Exceptions with their own tests below: users (own profile update), scans / bookingRequests (create).
  const cases = COLLECTIONS.flatMap(([col, id]) =>
    Object.keys(ALL_ACTORS).flatMap((actor) => [
      [col, id, actor, "update"] as const,
      [col, id, actor, "delete"] as const,
    ]),
  ).filter(([col, , actor, op]) => !(col === "users" && op === "update" && actor === "driver1"));

  it.each(cases)("%s/%s: %s cannot %s", async (col, id, actorName, op) => {
    const ref = doc(db(env, ALL_ACTORS[actorName] as Actor), `${col}/${id}`);
    if (op === "update") await assertFails(updateDoc(ref, { operatorId: OP_A, hacked: true }));
    else await assertFails(deleteDoc(ref));
  });

  const creates = COLLECTIONS.filter(
    ([col]) => col !== "scans" && col !== "bookingRequests",
  ).flatMap(([col]) => Object.keys(ALL_ACTORS).map((actor) => [col, actor] as const));

  it.each(creates)("%s: %s cannot create a document", async (col, actorName) => {
    const ref = doc(
      db(env, ALL_ACTORS[actorName] as Actor),
      `${col}/new-${actorName.replace(/\W/g, "")}`,
    );
    await assertFails(setDoc(ref, { operatorId: OP_A, ownerUserId: "driver1", amountCents: 0 }));
  });

  it("an operator admin cannot rewrite their own rate table, policy, subscription or entitlements", async () => {
    const admin = db(env, staff(OP_A, "admin"));
    await assertFails(updateDoc(doc(admin, `rateTables/${OP_A}-rt`), { version: 2 }));
    await assertFails(updateDoc(doc(admin, `policies/${OP_A}-pol`), { adminFeeCents: 0 }));
    await assertFails(updateDoc(doc(admin, `subscriptions/${OP_A}`), { plan: "enterprise" }));
    await assertFails(updateDoc(doc(admin, `entitlements/${OP_A}`), { "modules.rfid": true }));
  });

  it("a driver cannot mark their own notice paid, cancel it, or change a session", async () => {
    const d = db(env, ALL_ACTORS.driver1 as Actor);
    await assertFails(updateDoc(doc(d, `notices/${OP_A}-n1`), { status: "PAID" }));
    await assertFails(updateDoc(doc(d, `sessions/${OP_A}-s1`), { status: "ACTIVE", endAt: 9e15 }));
    await assertFails(updateDoc(doc(d, `payments/${OP_A}-p1`), { status: "CONFIRMED" }));
  });

  it("a driver cannot claim a vehicle or mark it verified", async () => {
    const d = db(env, ALL_ACTORS.driver2 as Actor);
    await assertFails(
      setDoc(doc(d, "vehicles/XY0001"), {
        plate: "XY0001",
        ownerUserId: "driver2",
        verified: true,
      }),
    );
    await assertFails(
      updateDoc(doc(db(env, ALL_ACTORS.driver1 as Actor), "vehicles/LT1234"), { verified: false }),
    );
  });

  it("nobody can write the audit log", async () => {
    for (const actor of Object.values(ALL_ACTORS)) {
      await assertFails(
        setDoc(doc(db(env, actor), "auditLog/forged"), { operatorId: OP_A, action: "x" }),
      );
    }
  });
});

describe("a driver's profile (users/{uid})", () => {
  const driver = () => db(env, ALL_ACTORS.driver1 as Actor);
  const ref = (d: ReturnType<typeof driver>) => doc(d, "users/driver1");

  it("can change their own name and language", async () => {
    await assertSucceeds(updateDoc(ref(driver()), { name: "Driver 1", language: "itaukei" }));
  });

  it("can change just one of them", async () => {
    await assertSucceeds(updateDoc(ref(driver()), { name: "Only name" }));
    await assertSucceeds(updateDoc(ref(driver()), { language: "hi" }));
  });

  it.each([
    ["phone", { name: "x", language: "en", phone: "+6790009999" }],
    ["identityStatus", { name: "x", language: "en", identityStatus: "verified" }],
    ["identityRef", { name: "x", language: "en", identityRef: "ref" }],
    ["a non-string name", { name: 5, language: "en" }],
    ["a very long name", { name: "x".repeat(101), language: "en" }],
    ["a very long language", { name: "x", language: "y".repeat(21) }],
  ])("cannot change %s", async (_n, patch) => {
    await assertFails(updateDoc(ref(driver()), patch));
  });

  it("cannot edit someone else's profile, or create or delete one", async () => {
    await assertFails(updateDoc(doc(driver(), "users/driver2"), { name: "x", language: "en" }));
    await assertFails(setDoc(doc(driver(), "users/driver9"), { name: "x", language: "en" }));
    await assertFails(deleteDoc(ref(driver())));
  });

  it("staff and anonymous users cannot edit a driver's profile", async () => {
    await assertFails(
      updateDoc(doc(db(env, staff(OP_A, "admin")), "users/driver1"), { name: "x", language: "en" }),
    );
    await assertFails(
      updateDoc(doc(db(env, { kind: "anon" }), "users/driver1"), { name: "x", language: "en" }),
    );
  });
});

describe("scans (officers append their own scans)", () => {
  const officer = staff(OP_A, "officer");
  const valid = () => ({
    operatorId: OP_A,
    officerId: officer.kind === "staff" ? officer.uid : "",
    method: "anpr",
    plateRead: "LT1234",
    confidence: 0.93,
    createdAt: serverTimestamp(),
  });
  const scan = (actor: Actor, id: string) => doc(db(env, actor), `scans/${id}`);

  it("an officer can create a scan for their own operator", async () => {
    await assertSucceeds(setDoc(scan(officer, "new1"), valid()));
  });

  it("optional fields from the design are allowed", async () => {
    await assertSucceeds(
      setDoc(scan(officer, "new2"), {
        ...valid(),
        confirmedPlate: "LT1234",
        statusShown: "VALID",
        gps: { lat: -18.14, lng: 178.44 },
        time: 1,
        deviceId: "dev1",
      }),
    );
  });

  it.each([
    ["for another officer", { officerId: "someone-else" }],
    ["for another operator", { operatorId: OP_B }],
    ["with a client-supplied createdAt", { createdAt: new Date() }],
    ["without a plateRead", { plateRead: undefined }],
    ["with an unknown field (ownerUserId)", { ownerUserId: "driver1" }],
    ["with an unknown field (status)", { status: "VALID" }],
  ])("cannot be created %s", async (_n, patch) => {
    const data: Record<string, unknown> = { ...valid(), ...patch };
    for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
    await assertFails(setDoc(scan(officer, "bad"), data));
  });

  it.each([...STAFF_ROLES.filter((r) => r !== "officer"), "driver", "platform", "anon"])(
    "%s cannot create a scan",
    async (who) => {
      const actor: Actor =
        who === "driver"
          ? { kind: "driver", uid: "driver1" }
          : who === "platform"
            ? { kind: "platform", role: "ops" }
            : who === "anon"
              ? { kind: "anon" }
              : staff(OP_A, who as StaffRole, 5);
      const uid = actor.kind === "staff" ? actor.uid : "driver1";
      await assertFails(setDoc(scan(actor, "bad"), { ...valid(), officerId: uid }));
    },
  );

  it("another operator's officer cannot write into this operator", async () => {
    const officerB = staff(OP_B, "officer");
    await assertFails(
      setDoc(scan(officerB, "bad"), { ...valid(), officerId: (officerB as { uid: string }).uid }),
    );
  });

  it("scans are append-only: no update, no delete, no overwrite", async () => {
    await assertSucceeds(setDoc(scan(officer, "once"), valid()));
    await assertFails(updateDoc(scan(officer, "once"), { plateRead: "XX0000" }));
    await assertFails(deleteDoc(scan(officer, "once")));
    await assertFails(setDoc(scan(officer, "once"), valid()));
  });
});

describe("bookingRequests (the officer's offline queue for Book Now / Delayed Booking)", () => {
  const request = (op: string, officer: Actor, over: Record<string, unknown> = {}) => {
    const data: Record<string, unknown> = {
      operatorId: op,
      officerId: officer.kind === "staff" ? officer.uid : "",
      deviceId: "dev1",
      kind: "bookNow",
      plate: "LT1234",
      zoneId: "z1",
      photos: ["gs://b/p1.jpg", "gs://b/p2.jpg"],
      plateConfirmed: true,
      createdAt: serverTimestamp(),
      ...over,
    };
    for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k];
    return data;
  };
  const ref = (actor: Actor, id: string) => doc(db(env, actor), `bookingRequests/${id}`);

  const officerA = staff(OP_A, "officer");

  it("an officer can queue a Book Now with the minimum 2 photos and a confirmed plate", async () => {
    await assertSucceeds(setDoc(ref(officerA, "r1"), request(OP_A, officerA)));
  });

  it("with optional fields from the design", async () => {
    await assertSucceeds(
      setDoc(
        ref(officerA, "r2"),
        request(OP_A, officerA, {
          offenceCode: "OV1",
          overstayId: "s1",
          gps: { lat: 1, lng: 2 },
          note: "n",
          time: 5,
        }),
      ),
    );
  });

  it.each([
    ["only one photo", { photos: ["gs://b/p1.jpg"] }],
    ["no photos", { photos: [] }],
    ["photos that are not a list", { photos: "gs://b/p1.jpg" }],
    ["an unconfirmed plate", { plateConfirmed: false }],
    ["no plate confirmation field", { plateConfirmed: undefined }],
    ["an unknown kind", { kind: "warning" }],
    ["another officer's id", { officerId: "someone-else" }],
    ["another operator's id", { operatorId: OP_B }],
    ["a client-supplied createdAt", { createdAt: new Date() }],
    ["a client-chosen status", { status: "ISSUED" }],
    ["a client-chosen amount", { amountCents: 0 }],
  ])("is rejected with %s", async (_n, patch) => {
    await assertFails(setDoc(ref(officerA, "bad"), request(OP_A, officerA, patch)));
  });

  it.each([...STAFF_ROLES.filter((r) => r !== "officer")])(
    "a %s cannot queue requests",
    async (role) => {
      const actor = staff(OP_A, role, 7);
      await assertFails(setDoc(ref(actor, "bad"), request(OP_A, actor)));
    },
  );

  it("drivers, platform staff and anonymous users cannot", async () => {
    for (const actor of [
      ALL_ACTORS.driver1,
      ALL_ACTORS["platform:ops"],
      ALL_ACTORS.anon,
    ] as Actor[]) {
      await assertFails(setDoc(ref(actor, "bad"), request(OP_A, officerA)));
    }
  });

  it("another operator's officer cannot queue into this operator", async () => {
    const officerB = staff(OP_B, "officer");
    await assertFails(setDoc(ref(officerB, "bad"), request(OP_A, officerB)));
  });

  it("is idempotent: a retried upload with the same id does not overwrite", async () => {
    await assertSucceeds(setDoc(ref(officerA, "same"), request(OP_A, officerA)));
    await assertFails(setDoc(ref(officerA, "same"), request(OP_A, officerA, { plate: "XX0000" })));
  });

  it("requests are never edited or deleted by the client", async () => {
    await assertSucceeds(setDoc(ref(officerA, "keep"), request(OP_A, officerA)));
    await assertFails(updateDoc(ref(officerA, "keep"), { plate: "XX0000" }));
    await assertFails(deleteDoc(ref(officerA, "keep")));
  });

  describe("Delayed Booking needs the advanced-enforcement module", () => {
    it("allowed when the module is on", async () => {
      await assertSucceeds(
        setDoc(ref(officerA, "d1"), request(OP_A, officerA, { kind: "delayedBooking" })),
      );
    });
    it("refused when the module is off, while Book Now still works", async () => {
      const officer = staff(OP_NO_MODULES, "officer");
      await assertFails(
        setDoc(ref(officer, "d1"), request(OP_NO_MODULES, officer, { kind: "delayedBooking" })),
      );
      await assertSucceeds(setDoc(ref(officer, "b1"), request(OP_NO_MODULES, officer)));
    });
  });

  describe("officers keep working when billing lapses (gates and field work never stop)", () => {
    it("the operator is past the non-payment grace (admin read-only) and the officer can still book and scan", async () => {
      const officer = staff(OP_READ_ONLY, "officer");
      await assertSucceeds(setDoc(ref(officer, "ro1"), request(OP_READ_ONLY, officer)));
      await assertSucceeds(
        setDoc(ref(officer, "ro2"), request(OP_READ_ONLY, officer, { kind: "delayedBooking" })),
      );
      await assertSucceeds(
        setDoc(doc(db(env, officer), "scans/ro-scan"), {
          operatorId: OP_READ_ONLY,
          officerId: (officer as { uid: string }).uid,
          method: "anpr",
          plateRead: "LT1234",
          createdAt: serverTimestamp(),
        }),
      );
    });
  });
});
