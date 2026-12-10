import { getAuth } from "firebase-admin/auth";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import { leavesNoAdmin } from "./policy";
import {
  acceptInvite,
  changeRole,
  deactivateStaff,
  inviteStaff,
  revokeInvite,
  type AuthPorts,
} from "./service";
import type { AuthErrorCode, Caller, Result, StaffInvite, StaffRecord } from "./types";

/**
 * Firebase wiring for the auth and roles service: Admin SDK adapters for the ports, and thin callables
 * that only translate the request and the result. All rules live in policy.ts and service.ts.
 * Collections: `staff`, `staffInvites`, `auditLog` (server-only; see docs/data-model.md).
 */

const app = () => (getApps().length > 0 ? getApps()[0]! : initializeApp());
const db = () => getFirestore(app());

export function firebasePorts(): AuthPorts {
  return {
    now: () => Date.now(),
    newId: () => db().collection("staffInvites").doc().id,
    // MFA needs Identity Platform. It is enforced everywhere except the local emulator; a deployed
    // project without MFA enabled therefore cannot manage staff until it is switched on (intended).
    requireMfa: process.env.FUNCTIONS_EMULATOR !== "true",
    directory: {
      async setStaffClaims(uid, claims) {
        // Staff claims are the only custom claims we set; null removes staff access entirely.
        await getAuth(app()).setCustomUserClaims(uid, claims);
      },
      async revokeSessions(uid) {
        await getAuth(app()).revokeRefreshTokens(uid);
      },
    },
    store: {
      async getStaff(uid) {
        const s = await db().doc(`staff/${uid}`).get();
        return s.exists ? (s.data() as StaffRecord) : undefined;
      },
      async getInvite(id) {
        if (id === "" || id.includes("/")) return undefined;
        const s = await db().doc(`staffInvites/${id}`).get();
        return s.exists ? (s.data() as StaffInvite) : undefined;
      },
      async findPendingInvite(operatorId, email) {
        const q = await db()
          .collection("staffInvites")
          .where("operatorId", "==", operatorId)
          .where("email", "==", email)
          .where("status", "==", "pending")
          .limit(1)
          .get();
        return q.empty ? undefined : (q.docs[0]!.data() as StaffInvite);
      },
      async putInvite(invite) {
        await db().doc(`staffInvites/${invite.id}`).create(invite);
      },
      async updateInvite(id, patch) {
        await db().doc(`staffInvites/${id}`).update(patch);
      },
      async acceptInvite(inviteId, staff) {
        return db().runTransaction(async (tx) => {
          const ref = db().doc(`staffInvites/${inviteId}`);
          const snap = await tx.get(ref);
          if (!snap.exists || (snap.data() as StaffInvite).status !== "pending") return false;
          tx.update(ref, { status: "accepted", acceptedBy: staff.uid });
          tx.set(db().doc(`staff/${staff.uid}`), staff);
          return true;
        });
      },
      async changeStaff(uid, patch, now) {
        return db().runTransaction(async (tx) => {
          const ref = db().doc(`staff/${uid}`);
          const snap = await tx.get(ref);
          if (!snap.exists) return "NOT_FOUND" as const;
          const current = snap.data() as StaffRecord;
          if (current.status !== "active") {
            // A deactivation may have committed after the caller read the record. Never change (or re-grant
            // claims to) a disabled member; a repeated deactivation is a harmless no-op.
            return patch.role === undefined && patch.status === "disabled"
              ? current
              : ("NOT_FOUND" as const);
          }
          const nextRole = patch.role ?? current.role;
          const demoting =
            current.status === "active" &&
            (patch.status === "disabled" || nextRole !== current.role);
          if (demoting && current.role === "admin") {
            const admins = await tx.get(
              db()
                .collection("staff")
                .where("operatorId", "==", current.operatorId)
                .where("role", "==", "admin")
                .where("status", "==", "active"),
            );
            const newRole = patch.status === "disabled" ? undefined : nextRole;
            if (leavesNoAdmin(current, newRole, admins.size)) return "LAST_ADMIN" as const;
          }
          const next: StaffRecord = { ...current, ...patch, updatedAt: now };
          tx.set(ref, next);
          return next;
        });
      },
    },
    audit: {
      async append(entry) {
        await db().collection("auditLog").add(entry);
      },
    },
    mailer: {
      async sendStaffInvite(invite) {
        // No email sender is chosen yet (adding a vendor needs sign-off). The invite is stored and
        // can be delivered by hand: the invitee signs in with an email link, then calls acceptStaffInvite.
        console.warn(
          `staff invite ${invite.id} created for ${invite.email}; email delivery is not configured`,
        );
      },
    },
  };
}

const HTTPS_CODE: Record<AuthErrorCode, ConstructorParameters<typeof HttpsError>[0]> = {
  UNAUTHENTICATED: "unauthenticated",
  PERMISSION_DENIED: "permission-denied",
  INVALID_ARGUMENT: "invalid-argument",
  NOT_FOUND: "not-found",
  FAILED_PRECONDITION: "failed-precondition",
  ALREADY_EXISTS: "already-exists",
};

export function callerOf(req: CallableRequest<unknown>): Caller {
  if (!req.auth) throw new HttpsError("unauthenticated", "sign in first");
  const t = req.auth.token;
  const firebase = t.firebase as { sign_in_second_factor?: string } | undefined;
  return {
    uid: req.auth.uid,
    email: t.email,
    emailVerified: t.email_verified,
    secondFactor: firebase?.sign_in_second_factor !== undefined,
    operatorId: typeof t.operatorId === "string" ? t.operatorId : undefined,
    role: typeof t.role === "string" ? t.role : undefined,
    platformRole: typeof t.platformRole === "string" ? t.platformRole : undefined,
  };
}

function unwrap<T extends object>(r: Result<T>): T {
  if (!r.ok)
    throw new HttpsError(HTTPS_CODE[r.error.code], r.error.message, { reason: r.error.reason });
  const out: Record<string, unknown> = { ...r };
  delete out.ok;
  return out as T;
}

const data = (req: CallableRequest<unknown>) => (req.data ?? {}) as Record<string, string>;

export const inviteStaffMember = onCall(async (req) =>
  unwrap(await inviteStaff(firebasePorts(), callerOf(req), data(req) as never)),
);
export const revokeStaffInvite = onCall(async (req) =>
  unwrap(await revokeInvite(firebasePorts(), callerOf(req), data(req) as never)),
);
export const acceptStaffInvite = onCall(async (req) =>
  unwrap(await acceptInvite(firebasePorts(), callerOf(req), data(req) as never)),
);
export const changeStaffRole = onCall(async (req) =>
  unwrap(await changeRole(firebasePorts(), callerOf(req), data(req) as never)),
);
export const deactivateStaffMember = onCall(async (req) =>
  unwrap(await deactivateStaff(firebasePorts(), callerOf(req), data(req) as never)),
);
