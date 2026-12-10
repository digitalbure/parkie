import { transitionSession } from "../domain/session-state";
import { resolveVersion } from "../domain/versioning";
import type { EnforcementPolicy } from "../domain/policy";
import type { JobKind, SessionRecord } from "./types";

export interface TickPorts {
  now(): number;
  getSession(id: string): Promise<SessionRecord | undefined>;
  getPolicyVersions(operatorId: string): Promise<EnforcementPolicy[]>;
  /**
   * Writes the new state only if the session is still in `expected` status with the same end
   * (compare-and-set); false if it moved, e.g. an extension landed meanwhile.
   */
  updateSessionState(
    id: string,
    expected: { status: SessionRecord["status"]; endAt: number },
    next: SessionRecord,
  ): Promise<boolean>;
  /** Sends an expiry reminder. A no-op until a notification channel exists. */
  sendReminder(session: SessionRecord): Promise<void>;
}

export type JobOutcome = "APPLIED" | "NO_CHANGE" | "SESSION_GONE" | "NO_POLICY";

/**
 * Runs a Cloud Tasks job for a session. Time-driven moves go through the session state machine (TICK), so a
 * late or repeated task is harmless: the machine only moves a session when its time has really come.
 */
export async function runSessionJob(
  p: TickPorts,
  sessionId: string,
  kind: JobKind,
  /** The end the job was scheduled for. A reminder for an end that has since been extended is dropped. */
  scheduledEndAt?: number,
): Promise<JobOutcome> {
  const session = await p.getSession(sessionId);
  if (!session) return "SESSION_GONE";
  if (kind === "REMINDER") {
    // Only remind a session that is still running; one extended or ended since needs no reminder.
    const stale = scheduledEndAt !== undefined && scheduledEndAt !== session.endAt;
    if (!stale && (session.status === "ACTIVE" || session.status === "EXPIRING")) {
      await p.sendReminder(session);
    }
    return "NO_CHANGE";
  }
  // The policy applied is the one the session was started under, so a later version cannot change its rules.
  const policies = await p.getPolicyVersions(session.operatorId);
  const policy =
    policies.find((x) => x.version === session.policyVersion) ?? resolveVersion(policies, p.now());
  if (!policy) return "NO_POLICY";
  const r = transitionSession(session, { type: "TICK", now: p.now() }, { policy });
  if (!r.ok || r.state.status === session.status) return "NO_CHANGE";
  const next: SessionRecord = { ...session, ...r.state };
  return (await p.updateSessionState(
    sessionId,
    { status: session.status, endAt: session.endAt },
    next,
  ))
    ? "APPLIED"
    : "NO_CHANGE";
}
