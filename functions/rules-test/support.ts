import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, type Firestore } from "firebase/firestore";

export const STAFF_ROLES = ["admin", "supervisor", "officer", "finance", "viewer"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const PLATFORM_ROLES = [
  "superAdmin",
  "ops",
  "support",
  "identityReviewer",
  "finance",
  "auditor",
] as const;

/** Operators with the modules the rules gate on switched on / off / absent / read-only admin. */
export const OP_A = "opA";
export const OP_B = "opB";
/** Entitlements exist but every module is off. */
export const OP_NO_MODULES = "opNoModules";
/** No entitlements record at all (must fail closed for module-gated reads). */
export const OP_NO_ENTITLEMENTS = "opNoEntitlements";
/** Past the non-payment grace: admin is read-only, modules still on. */
export const OP_READ_ONLY = "opReadOnly";

export const PROJECT_ID = "parkie-rules-test";

export async function createEnv(): Promise<RulesTestEnvironment> {
  return initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(resolve(__dirname, "../../firestore.rules"), "utf8") },
  });
}

export type Actor =
  | { kind: "anon" }
  | { kind: "driver"; uid: string }
  | { kind: "staff"; operatorId: string; role: StaffRole; uid: string }
  | { kind: "platform"; role: (typeof PLATFORM_ROLES)[number] };

export function staffUid(operatorId: string, role: StaffRole, n = 1): string {
  return `${role}${n}-${operatorId}`;
}

export function db(env: RulesTestEnvironment, actor: Actor): Firestore {
  switch (actor.kind) {
    case "anon":
      return env.unauthenticatedContext().firestore() as unknown as Firestore;
    case "driver":
      return env.authenticatedContext(actor.uid).firestore() as unknown as Firestore;
    case "staff":
      return env
        .authenticatedContext(actor.uid, { operatorId: actor.operatorId, role: actor.role })
        .firestore() as unknown as Firestore;
    case "platform":
      return env
        .authenticatedContext(`platform-${actor.role}`, { platformRole: actor.role })
        .firestore() as unknown as Firestore;
  }
}

/** Seeds one operator's documents with security rules disabled. */
export async function seedOperator(
  env: RulesTestEnvironment,
  op: string,
  modules: { advancedEnforcement: boolean; rfid: boolean } | null,
  entitlementExtras: Record<string, unknown> = {},
): Promise<void> {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const d = ctx.firestore() as unknown as Firestore;
    const put = (path: string, data: Record<string, unknown>) => setDoc(doc(d, path), data);
    const o = { operatorId: op };

    await put(`operators/${op}`, { ...o, name: op, type: "private", fees: { commissionPct: 5 } });
    await put(`operatorProfiles/${op}`, { ...o, name: op, status: "active" });
    await put(`carParks/${op}-pub`, { ...o, published: true });
    await put(`carParks/${op}-priv`, { ...o, published: false });
    await put(`zones/${op}-pub`, { ...o, published: true });
    await put(`zones/${op}-priv`, { ...o, published: false });
    await put(`rateTables/${op}-rt`, { ...o, version: 1 });
    await put(`policies/${op}-pol`, { ...o, version: 1 });
    await put(`permits/${op}-pm`, { ...o, plate: "LT1234" });
    await put(`staff/${staffUid(op, "officer")}`, { ...o, roles: ["officer"] });
    await put(`devices/${op}-dev`, { ...o, officerId: staffUid(op, "officer") });
    await put(`subscriptions/${op}`, { ...o, plan: "professional" });
    if (modules) {
      await put(`entitlements/${op}`, {
        ...o,
        plan: "professional",
        modules,
        ...entitlementExtras,
      });
    }
    await put(`sessions/${op}-s1`, { ...o, ownerUserId: "driver1", plate: "LT1234" });
    await put(`sessions/${op}-unowned`, { ...o, ownerUserId: null, plate: "ZZ9999" });
    // driver2 paid for a plate nobody has registered (a visitor), and for driver3's plate.
    await put(`sessions/${op}-visitor`, {
      ...o,
      ownerUserId: null,
      payerUid: "driver2",
      plate: "VV0001",
    });
    await put(`sessions/${op}-paid-for`, {
      ...o,
      ownerUserId: "driver3",
      payerUid: "driver2",
      plate: "RR0002",
    });
    await put(`payments/${op}-p1`, { ...o, ownerUserId: "driver1", orderId: `${op}-o1` });
    await put(`delayedBookings/${op}-db1`, { ...o, plate: "LT1234" });
    await put(`notices/${op}-n1`, { ...o, ownerUserId: "driver1", plate: "LT1234" });
    await put(`notices/${op}-unowned`, { ...o, ownerUserId: null, plate: "ZZ9999" });
    await put(`disputes/${op}-d1`, { ...o, ownerUserId: "driver1", noticeId: `${op}-n1` });
    await put(`warnings/${op}-w1`, {
      ...o,
      ownerUserId: "driver1",
      plate: "LT1234",
      kind: "WARNING",
    });
    // driver2 paid the penalty of driver1's notice: the payer reads it, the registered owner does not.
    await put(`noticePayments/${op}-np1`, {
      ...o,
      ownerUserId: "driver2",
      noticeId: `${op}-n1`,
      orderId: `${op}-no1`,
    });
    await put(`refunds/${op}-rf1`, { ...o, requestedBy: "driver1", sessionId: `${op}-s1` });
    // Server bookkeeping: no client ever reads these.
    await put(`noticeKeys/${op}-k1`, { recordId: `${op}-n1`, kind: "NOTICE" });
    await put(`noticeCounters/${op}-2026`, { ...o, year: "2026", next: 1 });
    await put(`plateOffenceMarks/${op}-LT1234`, { ...o, plate: "LT1234" });
    await put(`settlements/${op}-st1`, { ...o, net: 1000 });
    await put(`dashboardStats/${op}-ds1`, { ...o, revenue: 1000 });
    await put(`auditLog/${op}-al1`, { ...o, action: "x" });
    await put(`tags/${op}-t1`, { ...o, tid: "t1" });
    await put(`scans/${op}-sc1`, { ...o, officerId: staffUid(op, "officer"), plateRead: "LT1234" });
    await put(`bookingRequests/${op}-br1`, {
      ...o,
      officerId: staffUid(op, "officer"),
      kind: "bookNow",
    });
  });
}

export async function seedGlobal(env: RulesTestEnvironment): Promise<void> {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const d = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(d, "plans/professional"), { modules: {} });
    await setDoc(doc(d, "operatorProfiles/opSuspended"), {
      operatorId: "opSuspended",
      name: "Suspended",
      status: "suspended",
    });
    await setDoc(doc(d, "users/driver1"), {
      name: "Driver One",
      language: "en",
      phone: "+6790000001",
    });
    await setDoc(doc(d, "users/driver2"), {
      name: "Driver Two",
      language: "en",
      phone: "+6790000002",
    });
    await setDoc(doc(d, "vehicles/LT1234"), {
      plate: "LT1234",
      ownerUserId: "driver1",
      verified: true,
    });
  });
}
