import { toPlate } from "../domain/plate";
import { fail, type Result } from "../payments/result";
import {
  MAX_VEHICLES_PER_USER,
  type PlateClaim,
  type RegistrationPorts,
  type UserRecord,
  type VehicleRecord,
} from "./types";

const text = (v: unknown, max: number): string | undefined | "BAD" => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") return "BAD";
  const t = v.trim();
  return t.length > max ? "BAD" : t === "" ? undefined : t;
};

/**
 * Creates the driver's profile on first sign-in (the phone comes from Firebase Auth, not the client).
 * Safe to call on every launch: an existing profile is returned untouched.
 */
export async function ensureProfile(
  p: RegistrationPorts,
  caller: { uid: string; phone?: string },
): Promise<Result<{ user: UserRecord; created: boolean }>> {
  if (!caller.uid) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  return p.transact(async (tx) => {
    const existing = await tx.getUser(caller.uid);
    if (existing) return { ok: true as const, user: existing, created: false };
    const now = p.now();
    const user: UserRecord = {
      uid: caller.uid,
      ...(caller.phone ? { phone: caller.phone } : {}),
      identityStatus: "UNVERIFIED",
      createdAt: now,
      updatedAt: now,
    };
    tx.setUser(user);
    return { ok: true as const, user, created: true };
  });
}

export interface UpdateProfileInput {
  name?: string;
  language?: string;
}

/**
 * The driver sets their name and language. Same limits as the client-write rule in firestore.rules (name up to
 * 100 characters, language up to 20), so the flow does not depend on a client being allowed to write.
 */
export async function updateProfile(
  p: RegistrationPorts,
  caller: { uid: string },
  input: UpdateProfileInput,
): Promise<Result<{ user: UserRecord }>> {
  if (!caller.uid) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  const name = text(input?.name, 100);
  const language = text(input?.language, 20);
  if (name === "BAD" || language === "BAD") {
    return fail("INVALID_ARGUMENT", "INVALID_DETAILS", "name or language is missing or too long");
  }
  if (name === undefined && language === undefined) {
    return fail("INVALID_ARGUMENT", "NOTHING_TO_UPDATE", "give a name or a language");
  }
  return p.transact(async (tx) => {
    const user = await tx.getUser(caller.uid);
    if (!user) return fail("FAILED_PRECONDITION", "PROFILE_REQUIRED", "create your profile first");
    const next: UserRecord = {
      ...user,
      ...(name ? { name } : {}),
      ...(language ? { language } : {}),
      updatedAt: p.now(),
    };
    tx.setUser(next);
    return { ok: true as const, user: next };
  });
}

/** The driver asks for a manual identity review. Needs a name on the profile. */
export async function requestIdentityReview(
  p: RegistrationPorts,
  caller: { uid: string },
): Promise<Result<{ user: UserRecord }>> {
  if (!caller.uid) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  return p.transact(async (tx) => {
    const user = await tx.getUser(caller.uid);
    if (!user) return fail("FAILED_PRECONDITION", "PROFILE_REQUIRED", "create your profile first");
    if (user.identityStatus === "VERIFIED" || user.identityStatus === "PENDING") {
      return { ok: true as const, user };
    }
    if (!user.name || user.name.trim() === "") {
      return fail(
        "FAILED_PRECONDITION",
        "NAME_REQUIRED",
        "add your name before asking for a check",
      );
    }
    const next: UserRecord = { ...user, identityStatus: "PENDING", updatedAt: p.now() };
    tx.setUser(next);
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: "identity.requested",
      details: { uid: caller.uid },
      at: p.now(),
    });
    return { ok: true as const, user: next };
  });
}

export interface AddVehicleInput {
  plate: string;
  make?: string;
  model?: string;
  colour?: string;
}

/**
 * Registers a plate to the signed-in driver. It starts unverified: notices do not route to the account
 * until a reviewer approves it. A plate that already has another owner is refused, and a flag is left for
 * the reviewer (design threat table: one verified owner per plate).
 */
export async function addVehicle(
  p: RegistrationPorts,
  caller: { uid: string },
  input: AddVehicleInput,
): Promise<Result<{ vehicle: VehicleRecord; created: boolean }>> {
  if (!caller.uid) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  const plate = toPlate(String(input?.plate ?? ""));
  if (!plate.ok)
    return fail("INVALID_ARGUMENT", "INVALID_PLATE", `invalid plate (${plate.reason})`);
  const make = text(input.make, 40);
  const model = text(input.model, 40);
  const colour = text(input.colour, 30);
  if (make === "BAD" || model === "BAD" || colour === "BAD") {
    return fail("INVALID_ARGUMENT", "INVALID_DETAILS", "make, model or colour is too long");
  }
  const key = plate.plate.normalised;

  return p.transact(async (tx) => {
    const [user, existing, mine] = await Promise.all([
      tx.getUser(caller.uid),
      tx.getVehicle(key),
      tx.vehiclesOf(caller.uid),
    ]);
    if (!user) return fail("FAILED_PRECONDITION", "PROFILE_REQUIRED", "create your profile first");
    const now = p.now();

    if (existing) {
      if (existing.ownerUserId === caller.uid) {
        return { ok: true as const, vehicle: existing, created: false };
      }
      const id = `${key}_${caller.uid}`;
      const claim = await tx.getClaim(id);
      if (!claim || claim.status !== "OPEN") {
        const flag: PlateClaim = {
          id,
          plate: key,
          claimantUserId: caller.uid,
          currentOwnerUserId: existing.ownerUserId,
          status: "OPEN",
          createdAt: now,
        };
        tx.setClaim(flag);
        tx.audit({
          operatorId: "platform",
          actorUid: caller.uid,
          action: "plate.claimed",
          details: { plate: key, currentOwnerUserId: existing.ownerUserId },
          at: now,
        });
      }
      return fail(
        "ALREADY_EXISTS",
        "PLATE_ALREADY_REGISTERED",
        "this plate is registered to another account; a reviewer has been told",
      );
    }

    if (mine.length >= MAX_VEHICLES_PER_USER) {
      return fail(
        "FAILED_PRECONDITION",
        "VEHICLE_LIMIT",
        `an account can hold at most ${MAX_VEHICLES_PER_USER} vehicles`,
      );
    }
    const vehicle: VehicleRecord = {
      plate: key,
      plateDisplay: plate.plate.display,
      ownerUserId: caller.uid,
      ...(make ? { make } : {}),
      ...(model ? { model } : {}),
      ...(colour ? { colour } : {}),
      verified: false,
      createdAt: now,
    };
    tx.setVehicle(vehicle);
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: "vehicle.added",
      details: { plate: key },
      at: now,
    });
    return { ok: true as const, vehicle, created: true };
  });
}

/** The owner gives a plate up (car sold). Open claims on it are closed so the next person can register. */
export async function releaseVehicle(
  p: RegistrationPorts,
  caller: { uid: string },
  input: { plate: string },
): Promise<Result<{ released: boolean }>> {
  if (!caller.uid) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  const plate = toPlate(String(input?.plate ?? ""));
  if (!plate.ok)
    return fail("INVALID_ARGUMENT", "INVALID_PLATE", `invalid plate (${plate.reason})`);
  const key = plate.plate.normalised;
  return p.transact(async (tx) => {
    const [vehicle, claims] = await Promise.all([tx.getVehicle(key), tx.openClaims(key)]);
    if (!vehicle) return { ok: true as const, released: false }; // already gone: a retry is fine
    if (vehicle.ownerUserId !== caller.uid) {
      return fail("PERMISSION_DENIED", "NOT_VEHICLE_OWNER", "this vehicle is not on your account");
    }
    const now = p.now();
    tx.deleteVehicle(key);
    for (const c of claims) {
      tx.setClaim({
        ...c,
        status: "RESOLVED",
        resolution: "RELEASED_BY_OWNER",
        resolvedBy: caller.uid,
        resolvedAt: now,
      });
    }
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: "vehicle.released",
      details: { plate: key, wasVerified: vehicle.verified ? 1 : 0 },
      at: now,
    });
    return { ok: true as const, released: true };
  });
}
