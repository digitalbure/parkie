import { describe, expect, it } from "vitest";
import { createPolicy } from "../domain/policy";
import { MINUTE_MS } from "../domain/time";
import { runSessionJob, type TickPorts } from "./ticks";
import type { SessionRecord } from "./types";

const T0 = Date.parse("2026-12-10T09:00:00+12:00");
const policy = createPolicy({
  id: "p",
  operatorId: "opA",
  version: 1,
  effectiveFrom: 0,
  operatorType: "council",
  carGoneAction: "cancel",
});

const session = (over: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    id: "s1",
    operatorId: "opA",
    status: "ACTIVE",
    startAt: T0,
    endAt: T0 + 60 * MINUTE_MS,
    delayedBooking: "NONE",
    policyVersion: 1,
    ...over,
  }) as SessionRecord;

function world(s: SessionRecord | undefined, now: number) {
  const w = { s, now, reminders: 0, casFails: false };
  const ports: TickPorts = {
    now: () => w.now,
    async getSession() {
      return w.s;
    },
    async getPolicyVersions() {
      return [policy];
    },
    async updateSessionState(_id, expected, next) {
      if (w.casFails || w.s?.status !== expected.status || w.s.endAt !== expected.endAt)
        return false;
      w.s = next;
      return true;
    },
    async sendReminder() {
      w.reminders++;
    },
  };
  return { w, ports };
}

describe("session jobs", () => {
  it.each([
    ["before the expiring threshold", T0 + 30 * MINUTE_MS, "ACTIVE", "NO_CHANGE"],
    ["inside the expiring threshold", T0 + 51 * MINUTE_MS, "EXPIRING", "APPLIED"],
    ["at the end instant (not yet expired)", T0 + 60 * MINUTE_MS, "EXPIRING", "APPLIED"],
    ["after the end", T0 + 60 * MINUTE_MS + 1000, "EXPIRED", "APPLIED"],
  ])("a tick %s -> %s", async (_n, now, status, outcome) => {
    const { w, ports } = world(session(), now);
    expect(await runSessionJob(ports, "s1", "EXPIRE_TICK")).toBe(outcome);
    expect(w.s?.status).toBe(status);
  });

  it("a repeated tick changes nothing", async () => {
    const { w, ports } = world(session({ status: "EXPIRED" }), T0 + 61 * MINUTE_MS);
    expect(await runSessionJob(ports, "s1", "EXPIRE_TICK")).toBe("NO_CHANGE");
    expect(w.s?.status).toBe("EXPIRED");
  });

  it("an ended session is never moved by a late tick", async () => {
    const { w, ports } = world(session({ status: "ENDED" }), T0 + 90 * MINUTE_MS);
    expect(await runSessionJob(ports, "s1", "EXPIRE_TICK")).toBe("NO_CHANGE");
    expect(w.s?.status).toBe("ENDED");
  });

  it("a lost compare-and-set is not an error", async () => {
    const { w, ports } = world(session(), T0 + 61 * MINUTE_MS);
    w.casFails = true;
    expect(await runSessionJob(ports, "s1", "EXPIRE_TICK")).toBe("NO_CHANGE");
  });

  it("a missing session is reported, not thrown", async () => {
    expect(await runSessionJob(world(undefined, T0).ports, "s1", "EXPIRE_TICK")).toBe(
      "SESSION_GONE",
    );
  });

  it("reminders go only to sessions still running", async () => {
    const running = world(session(), T0 + 45 * MINUTE_MS);
    await runSessionJob(running.ports, "s1", "REMINDER");
    expect(running.w.reminders).toBe(1);
    const done = world(session({ status: "ENDED" }), T0 + 45 * MINUTE_MS);
    await runSessionJob(done.ports, "s1", "REMINDER");
    expect(done.w.reminders).toBe(0);
  });
});

describe("jobs after an extension", () => {
  it("a reminder scheduled for the old end is dropped once the session was extended", async () => {
    const { w, ports } = world(session({ endAt: T0 + 120 * MINUTE_MS }), T0 + 50 * MINUTE_MS);
    await runSessionJob(ports, "s1", "REMINDER", T0 + 60 * MINUTE_MS);
    expect(w.reminders).toBe(0);
    await runSessionJob(ports, "s1", "REMINDER", T0 + 120 * MINUTE_MS);
    expect(w.reminders).toBe(1);
  });

  it("a stale tick cannot write over an extension that lands during it (compare-and-set on the end)", async () => {
    const { w, ports } = world(session(), T0 + 55 * MINUTE_MS);
    const original = ports.getSession;
    ports.getSession = async () => {
      const seen = await original("s1");
      // the extension commits after the tick read the session
      w.s = { ...w.s!, endAt: T0 + 120 * MINUTE_MS };
      return seen;
    };
    expect(await runSessionJob(ports, "s1", "EXPIRING_TICK")).toBe("NO_CHANGE");
    expect(w.s?.endAt).toBe(T0 + 120 * MINUTE_MS);
    expect(w.s?.status).toBe("ACTIVE");
  });
});
