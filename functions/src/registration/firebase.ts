import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore, type Transaction } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import type { ErrorCode } from "../payments/result";
import {
  addVehicle,
  ensureProfile,
  releaseVehicle,
  requestIdentityReview,
  updateProfile,
  type UpdateProfileInput,
} from "./register";
import {
  decideIdentity,
  decideVehicle,
  dismissClaim,
  reassignVehicle,
  type DecideIdentityInput,
  type DecideVehicleInput,
  type ReassignVehicleInput,
} from "./review";
import type {
  PlateClaim,
  PlatformCaller,
  RegistrationPorts,
  RegistrationTx,
  UserRecord,
  VehicleRecord,
} from "./types";

/**
 * Firebase wiring for driver and vehicle registration. Rules live in register.ts and review.ts; this file maps
 * the transaction port onto Firestore. Collections: users, vehicles, plateClaims, auditLog.
 * Plate claims and the reviewer actions are reachable only through these functions (rules deny clients).
 */

const app = () => (getApps().length > 0 ? getApps()[0]! : initializeApp());
const db = (): Firestore => getFirestore(app());

const strip = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Ids come from callers: a slash or empty string would address another path. */
const idOk = (id: string) => id !== "" && !id.includes("/") && id !== "." && id !== "..";

export function registrationPorts(): RegistrationPorts {
  return {
    now: () => Date.now(),
    transact: (fn) =>
      db().runTransaction(async (t: Transaction) => {
        const tx: RegistrationTx = {
          async getUser(uid) {
            if (!idOk(uid)) return undefined;
            const s = await t.get(db().doc(`users/${uid}`));
            return s.exists ? (s.data() as UserRecord) : undefined;
          },
          async getVehicle(plate) {
            if (!idOk(plate)) return undefined;
            const s = await t.get(db().doc(`vehicles/${plate}`));
            return s.exists ? (s.data() as VehicleRecord) : undefined;
          },
          async vehiclesOf(uid) {
            const q = await t.get(db().collection("vehicles").where("ownerUserId", "==", uid));
            return q.docs.map((d) => d.data() as VehicleRecord);
          },
          async openClaims(plate) {
            const q = await t.get(
              db()
                .collection("plateClaims")
                .where("plate", "==", plate)
                .where("status", "==", "OPEN"),
            );
            return q.docs.map((d) => d.data() as PlateClaim);
          },
          async getClaim(id) {
            if (!idOk(id)) return undefined;
            const s = await t.get(db().doc(`plateClaims/${id}`));
            return s.exists ? (s.data() as PlateClaim) : undefined;
          },
          // set (not merge) so a removed field really goes.
          setUser: (u) => void t.set(db().doc(`users/${u.uid}`), strip(u)),
          setVehicle: (v) => void t.set(db().doc(`vehicles/${v.plate}`), strip(v)),
          deleteVehicle: (plate) => void t.delete(db().doc(`vehicles/${plate}`)),
          setClaim: (c) => void t.set(db().doc(`plateClaims/${c.id}`), strip(c)),
          audit: (a) => void t.create(db().collection("auditLog").doc(), strip(a)),
        };
        return fn(tx);
      }),
  };
}

const HTTPS_CODE: Record<ErrorCode, ConstructorParameters<typeof HttpsError>[0]> = {
  UNAUTHENTICATED: "unauthenticated",
  PERMISSION_DENIED: "permission-denied",
  INVALID_ARGUMENT: "invalid-argument",
  NOT_FOUND: "not-found",
  FAILED_PRECONDITION: "failed-precondition",
  ALREADY_EXISTS: "already-exists",
};

type Req = { auth?: { uid: string; token: Record<string, unknown> }; data: unknown };

function unwrap<T>(
  r:
    ({ ok: true } & T) | { ok: false; error: { code: ErrorCode; reason: string; message: string } },
): T {
  if (!r.ok) {
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  }
  return r;
}

const signedIn = (req: Req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  return req.auth;
};

const platformCaller = (req: Req): PlatformCaller => {
  const a = signedIn(req);
  const role = a.token.platformRole;
  return { uid: a.uid, ...(typeof role === "string" ? { platformRole: role } : {}) };
};

const body = <T>(req: Req) => (req.data ?? {}) as T;

/** First call after sign-in: creates the profile (phone from the verified token). */
export const registerDriverProfile = onCall(async (req) => {
  const a = signedIn(req);
  const phone = typeof a.token.phone_number === "string" ? a.token.phone_number : undefined;
  const r = unwrap(
    await ensureProfile(registrationPorts(), { uid: a.uid, ...(phone ? { phone } : {}) }),
  );
  return { user: r.user, created: r.created };
});

export const updateDriverProfile = onCall(async (req) => {
  const a = signedIn(req);
  return {
    user: unwrap(
      await updateProfile(registrationPorts(), { uid: a.uid }, body<UpdateProfileInput>(req)),
    ).user,
  };
});

export const requestIdentityCheck = onCall(async (req) => {
  const a = signedIn(req);
  return { user: unwrap(await requestIdentityReview(registrationPorts(), { uid: a.uid })).user };
});

export const addDriverVehicle = onCall(async (req) => {
  const a = signedIn(req);
  const r = unwrap(
    await addVehicle(registrationPorts(), { uid: a.uid }, body<{ plate: string }>(req)),
  );
  return { vehicle: r.vehicle, created: r.created };
});

export const releaseDriverVehicle = onCall(async (req) => {
  const a = signedIn(req);
  return unwrap(
    await releaseVehicle(registrationPorts(), { uid: a.uid }, body<{ plate: string }>(req)),
  );
});

export const reviewDriverIdentity = onCall(async (req) =>
  unwrap(
    await decideIdentity(registrationPorts(), platformCaller(req), body<DecideIdentityInput>(req)),
  ),
);

export const reviewDriverVehicle = onCall(async (req) =>
  unwrap(
    await decideVehicle(registrationPorts(), platformCaller(req), body<DecideVehicleInput>(req)),
  ),
);

export const reassignDriverVehicle = onCall(async (req) =>
  unwrap(
    await reassignVehicle(
      registrationPorts(),
      platformCaller(req),
      body<ReassignVehicleInput>(req),
    ),
  ),
);

export const dismissPlateClaim = onCall(async (req) =>
  unwrap(
    await dismissClaim(
      registrationPorts(),
      platformCaller(req),
      body<{ claimId: string; reason: string }>(req),
    ),
  ),
);
