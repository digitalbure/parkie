import type { AuditEntry } from "../payments/types";

/**
 * Driver and vehicle registration (design §4.1, §13.1).
 *
 * Collections: users/{uid}, vehicles/{normalisedPlate}, plateClaims/{plate}_{claimantUid}, platformSettings/identity.
 * No identity documents or images are stored here: `identityRef` is an opaque reference a reviewer (or, later,
 * a verification vendor) attaches.
 */

export type IdentityStatus = "UNVERIFIED" | "PENDING" | "VERIFIED" | "REJECTED";

export interface UserRecord {
  uid: string;
  phone?: string;
  name?: string;
  language?: string;
  identityStatus: IdentityStatus;
  identityRef?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VehicleRecord {
  /** Normalised plate; also the document id. */
  plate: string;
  plateDisplay: string;
  ownerUserId: string;
  make?: string;
  model?: string;
  colour?: string;
  /** True once a platform reviewer has approved this registration. Notices route to the owner only then. */
  verified: boolean;
  verifiedAt?: number;
  verifiedBy?: string;
  tagIds?: string[];
  createdAt: number;
}

/** A second account tried to register a plate that already has an owner. Reviewed by hand. */
export interface PlateClaim {
  id: string;
  plate: string;
  claimantUserId: string;
  currentOwnerUserId: string;
  status: "OPEN" | "RESOLVED";
  resolution?: "DISMISSED" | "REASSIGNED" | "RELEASED_BY_OWNER";
  resolvedBy?: string;
  resolvedAt?: number;
  createdAt: number;
}

/** Platform-wide switches. Missing document or field means the default (off). */
export interface IdentitySettings {
  /** Design §4.1 step 8: identity before a second session. Built, but off until the owner enables it. */
  requireIdentityForSecondSession: boolean;
}

export const DEFAULT_IDENTITY_SETTINGS: IdentitySettings = {
  requireIdentityForSecondSession: false,
};

/** The most vehicles one account may register. The design doc gives no figure; this is a proposal. */
export const MAX_VEHICLES_PER_USER = 10;

/** Platform roles allowed to review identities and plate registrations (custom claim `platformRole`). */
export const REVIEWER_ROLES = ["identityReviewer", "superAdmin"] as const;

export interface PlatformCaller {
  uid: string;
  platformRole?: string;
}

export type PlatformAudit = AuditEntry;

/** Reads and writes inside one transaction. Use cases read first, then write (Firestore's rule). */
export interface RegistrationTx {
  getUser(uid: string): Promise<UserRecord | undefined>;
  getVehicle(plate: string): Promise<VehicleRecord | undefined>;
  vehiclesOf(uid: string): Promise<VehicleRecord[]>;
  openClaims(plate: string): Promise<PlateClaim[]>;
  getClaim(id: string): Promise<PlateClaim | undefined>;
  setUser(u: UserRecord): void;
  setVehicle(v: VehicleRecord): void;
  deleteVehicle(plate: string): void;
  setClaim(c: PlateClaim): void;
  audit(a: PlatformAudit): void;
}

export interface RegistrationPorts {
  now(): number;
  transact<T>(fn: (tx: RegistrationTx) => Promise<T>): Promise<T>;
}
