import type {
  PlateClaim,
  PlatformAudit,
  RegistrationPorts,
  RegistrationTx,
  UserRecord,
  VehicleRecord,
} from "./types";

export const T0 = Date.parse("2026-12-10T09:00:00+12:00");

export const REVIEWER = { uid: "rev1", platformRole: "identityReviewer" };

export function makeWorld() {
  const w = {
    time: T0,
    users: new Map<string, UserRecord>(),
    vehicles: new Map<string, VehicleRecord>(),
    claims: new Map<string, PlateClaim>(),
    audit: [] as PlatformAudit[],
    transactions: 0,
  };
  const ports: RegistrationPorts = {
    now: () => w.time,
    async transact(fn) {
      // Buffer writes and apply them on return, like a real transaction; a throw applies none.
      const writes: Array<() => void> = [];
      const tx: RegistrationTx = {
        getUser: async (uid) => w.users.get(uid),
        getVehicle: async (plate) => w.vehicles.get(plate),
        vehiclesOf: async (uid) => [...w.vehicles.values()].filter((v) => v.ownerUserId === uid),
        openClaims: async (plate) =>
          [...w.claims.values()].filter((c) => c.plate === plate && c.status === "OPEN"),
        getClaim: async (id) => w.claims.get(id),
        setUser: (u) => writes.push(() => w.users.set(u.uid, u)),
        setVehicle: (v) => writes.push(() => w.vehicles.set(v.plate, v)),
        deleteVehicle: (plate) => writes.push(() => w.vehicles.delete(plate)),
        setClaim: (c) => writes.push(() => w.claims.set(c.id, c)),
        audit: (a) => writes.push(() => w.audit.push(a)),
      };
      const r = await fn(tx);
      w.transactions++;
      writes.forEach((x) => x());
      return r;
    },
  };
  return { w, ports };
}

export const user = (uid: string, over: Partial<UserRecord> = {}): UserRecord => ({
  uid,
  name: uid,
  identityStatus: "UNVERIFIED",
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

export const vehicle = (
  plate: string,
  ownerUserId: string,
  over: Partial<VehicleRecord> = {},
): VehicleRecord => ({
  plate,
  plateDisplay: plate,
  ownerUserId,
  verified: false,
  createdAt: T0,
  ...over,
});
