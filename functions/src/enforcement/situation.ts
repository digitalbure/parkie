import type { EnforcementPolicy } from "../domain/policy";
import { MINUTE_MS, HOUR_MS, fijiLocal } from "../domain/time";
import { resolveVersion } from "../domain/versioning";
import type { SessionRecord } from "../payments/types";
import type { CardStatus, EnforcementPorts } from "./types";

/**
 * How long after its end an expired session still counts as the overstay a notice is about (and so as the
 * overstay key). Not in the design; confirm with the product owner. Later than this, the car is "no session".
 */
export const EXPIRED_LOOKBACK_MS = 24 * HOUR_MS;

export interface Situation {
  status: CardStatus;
  session?: SessionRecord;
  /** Identifies the overstay: the expired session's id, else the Fiji calendar day. */
  overstayId: string;
  paidUntil?: number;
  minutesOverdue?: number;
  /** The policy in force now (new notices are issued under it). */
  policy: EnforcementPolicy | undefined;
}

/** What the server believes about a plate in a zone right now. Times, not stored statuses, decide. */
export async function situationFor(
  p: EnforcementPorts,
  operatorId: string,
  zoneId: string,
  plate: string,
  now: number,
): Promise<Situation> {
  const [session, policies] = await Promise.all([
    p.sessions.latestForPlate(operatorId, zoneId, plate),
    p.catalog.getPolicyVersions(operatorId),
  ]);
  const policy = resolveVersion(policies, now);
  const day = `day-${fijiLocal(now).date}`;

  if (session) {
    // A grace window that has run out (the tick has not caught up yet) no longer blocks anything:
    // the session is treated as lapsed, like an EXPIRED one.
    const graceOpen =
      session.status === "GRACE" &&
      (session.graceEndsAt === undefined || now <= session.graceEndsAt);
    if (graceOpen) {
      return { status: "GRACE", session, overstayId: session.id, paidUntil: session.endAt, policy };
    }
    const running = session.status === "ACTIVE" || session.status === "EXPIRING";
    if (running && now <= session.endAt) {
      // The session's own policy version sets the "expiring" threshold, as it does for the tick.
      const own = policies.find((x) => x.version === session.policyVersion) ?? policy;
      const threshold = (own?.expiringThresholdMinutes ?? 0) * MINUTE_MS;
      const status = session.endAt - now <= threshold ? "EXPIRING" : "VALID";
      return { status, session, overstayId: session.id, paidUntil: session.endAt, policy };
    }
    const lapsed = running || session.status === "EXPIRED" || session.status === "GRACE";
    if (lapsed && now > session.endAt && now - session.endAt <= EXPIRED_LOOKBACK_MS) {
      return {
        status: "EXPIRED",
        session,
        overstayId: session.id,
        paidUntil: session.endAt,
        minutesOverdue: Math.floor((now - session.endAt) / MINUTE_MS),
        policy,
      };
    }
  }
  const registered = (await p.catalog.getVehicle(plate)) !== undefined;
  return {
    status: registered ? "NO_SESSION" : "UNREGISTERED_PLATE",
    overstayId: day,
    policy,
  };
}
