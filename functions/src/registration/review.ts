import { fail, type Failure, type Result } from "../payments/result";
import {
  MAX_VEHICLES_PER_USER,
  REVIEWER_ROLES,
  type PlatformCaller,
  type RegistrationPorts,
  type UserRecord,
  type VehicleRecord,
} from "./types";

const REASON_MAX = 500;

function guard(caller: PlatformCaller, reason: unknown): Failure | string {
  if (!caller.uid) return fail("UNAUTHENTICATED", "SIGN_IN_REQUIRED", "sign in first");
  if (!(REVIEWER_ROLES as readonly string[]).includes(caller.platformRole ?? "")) {
    return fail("PERMISSION_DENIED", "NOT_A_REVIEWER", "identity reviewers only");
  }
  const r = typeof reason === "string" ? reason.trim() : "";
  if (r === "" || r.length > REASON_MAX) {
    return fail("INVALID_ARGUMENT", "REASON_REQUIRED", `a reason of 1-${REASON_MAX} characters`);
  }
  return r;
}

export interface DecideIdentityInput {
  uid: string;
  decision: "APPROVE" | "REJECT";
  reason: string;
  /** Opaque reference to where the check is recorded (never an image or a document number). */
  identityRef?: string;
}

/** A reviewer approves or rejects a driver's identity by hand. Only a PENDING request can be decided. */
export async function decideIdentity(
  p: RegistrationPorts,
  caller: PlatformCaller,
  input: DecideIdentityInput,
): Promise<Result<{ user: UserRecord }>> {
  const g = guard(caller, input?.reason);
  if (typeof g !== "string") return g;
  if (input.decision !== "APPROVE" && input.decision !== "REJECT") {
    return fail("INVALID_ARGUMENT", "INVALID_DECISION", "decision must be APPROVE or REJECT");
  }
  const ref = typeof input.identityRef === "string" ? input.identityRef.trim() : "";
  if (ref.length > 100) return fail("INVALID_ARGUMENT", "INVALID_REF", "identityRef is too long");
  return p.transact(async (tx) => {
    const user = await tx.getUser(String(input.uid ?? ""));
    if (!user) return fail("NOT_FOUND", "USER_NOT_FOUND", "no such driver");
    const target = input.decision === "APPROVE" ? "VERIFIED" : "REJECTED";
    if (user.identityStatus === target) return { ok: true as const, user }; // repeat
    if (user.identityStatus !== "PENDING") {
      return fail("FAILED_PRECONDITION", "NOT_PENDING", "this driver has no check waiting");
    }
    const now = p.now();
    const next: UserRecord = {
      ...user,
      identityStatus: target,
      ...(ref && target === "VERIFIED" ? { identityRef: ref } : {}),
      updatedAt: now,
    };
    tx.setUser(next);
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: `identity.${target.toLowerCase()}`,
      details: { uid: user.uid, reason: g },
      at: now,
    });
    return { ok: true as const, user: next };
  });
}

export interface DecideVehicleInput {
  plate: string;
  decision: "APPROVE" | "REJECT";
  reason: string;
}

/**
 * A reviewer approves a vehicle registration (the owner's identity must already be verified) or rejects it,
 * which removes the registration so the plate is free again.
 */
export async function decideVehicle(
  p: RegistrationPorts,
  caller: PlatformCaller,
  input: DecideVehicleInput,
): Promise<Result<{ vehicle?: VehicleRecord; removed: boolean }>> {
  const g = guard(caller, input?.reason);
  if (typeof g !== "string") return g;
  if (input.decision !== "APPROVE" && input.decision !== "REJECT") {
    return fail("INVALID_ARGUMENT", "INVALID_DECISION", "decision must be APPROVE or REJECT");
  }
  return p.transact(async (tx) => {
    const vehicle = await tx.getVehicle(String(input.plate ?? ""));
    if (!vehicle) return fail("NOT_FOUND", "VEHICLE_NOT_FOUND", "no such vehicle");
    const now = p.now();
    if (input.decision === "REJECT") {
      tx.deleteVehicle(vehicle.plate);
      tx.audit({
        operatorId: "platform",
        actorUid: caller.uid,
        action: "vehicle.rejected",
        details: { plate: vehicle.plate, ownerUserId: vehicle.ownerUserId, reason: g },
        at: now,
      });
      return { ok: true as const, removed: true };
    }
    if (vehicle.verified) return { ok: true as const, vehicle, removed: false };
    const owner = await tx.getUser(vehicle.ownerUserId);
    if (!owner || owner.identityStatus !== "VERIFIED") {
      return fail(
        "FAILED_PRECONDITION",
        "OWNER_NOT_VERIFIED",
        "verify the owner's identity before the vehicle",
      );
    }
    const next: VehicleRecord = {
      ...vehicle,
      verified: true,
      verifiedAt: now,
      verifiedBy: caller.uid,
    };
    tx.setVehicle(next);
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: "vehicle.verified",
      details: { plate: vehicle.plate, ownerUserId: vehicle.ownerUserId, reason: g },
      at: now,
    });
    return { ok: true as const, vehicle: next, removed: false };
  });
}

export interface ReassignVehicleInput {
  plate: string;
  toUserId: string;
  reason: string;
}

/**
 * A reviewer moves a plate to another account after a claim. The new registration starts unverified, so
 * notices stop routing to anyone until the new owner is approved. All open claims on the plate are closed.
 */
export async function reassignVehicle(
  p: RegistrationPorts,
  caller: PlatformCaller,
  input: ReassignVehicleInput,
): Promise<Result<{ vehicle: VehicleRecord }>> {
  const g = guard(caller, input?.reason);
  if (typeof g !== "string") return g;
  return p.transact(async (tx) => {
    const key = String(input.plate ?? "");
    const toUid = String(input.toUserId ?? "");
    const [vehicle, target, claims, mine] = await Promise.all([
      tx.getVehicle(key),
      tx.getUser(toUid),
      tx.openClaims(key),
      tx.vehiclesOf(toUid),
    ]);
    if (!vehicle) return fail("NOT_FOUND", "VEHICLE_NOT_FOUND", "no such vehicle");
    if (!target) return fail("NOT_FOUND", "USER_NOT_FOUND", "no such driver");
    if (vehicle.ownerUserId === toUid) return { ok: true as const, vehicle }; // repeat
    if (mine.length >= MAX_VEHICLES_PER_USER) {
      return fail("FAILED_PRECONDITION", "VEHICLE_LIMIT", "that account is at its vehicle limit");
    }
    const now = p.now();
    const next: VehicleRecord = { ...vehicle, ownerUserId: toUid, verified: false };
    delete next.verifiedAt;
    delete next.verifiedBy;
    tx.setVehicle(next);
    for (const c of claims) {
      tx.setClaim({
        ...c,
        status: "RESOLVED",
        resolution: "REASSIGNED",
        resolvedBy: caller.uid,
        resolvedAt: now,
      });
    }
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: "vehicle.reassigned",
      details: { plate: vehicle.plate, from: vehicle.ownerUserId, to: toUid, reason: g },
      at: now,
    });
    return { ok: true as const, vehicle: next };
  });
}

/** A reviewer closes a claim without moving the plate. */
export async function dismissClaim(
  p: RegistrationPorts,
  caller: PlatformCaller,
  input: { claimId: string; reason: string },
): Promise<Result<{ dismissed: boolean }>> {
  const g = guard(caller, input?.reason);
  if (typeof g !== "string") return g;
  return p.transact(async (tx) => {
    const claim = await tx.getClaim(String(input.claimId ?? ""));
    if (!claim) return fail("NOT_FOUND", "CLAIM_NOT_FOUND", "no such claim");
    if (claim.status === "RESOLVED") return { ok: true as const, dismissed: false };
    const now = p.now();
    tx.setClaim({
      ...claim,
      status: "RESOLVED",
      resolution: "DISMISSED",
      resolvedBy: caller.uid,
      resolvedAt: now,
    });
    tx.audit({
      operatorId: "platform",
      actorUid: caller.uid,
      action: "plate.claim.dismissed",
      details: { claimId: claim.id, reason: g },
      at: now,
    });
    return { ok: true as const, dismissed: true };
  });
}
