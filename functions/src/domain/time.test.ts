import { describe, expect, it } from "vitest";
import { fijiLocal } from "./time";

describe("fijiLocal (UTC+12)", () => {
  it.each([
    // [ISO instant, date, month, minuteOfDay, weekday]
    ["2026-12-10T12:00:00Z", "2026-12-11", "2026-12", 0, 5], // Fri 00:00 local
    ["2026-12-10T11:59:00Z", "2026-12-10", "2026-12", 1439, 4], // Thu 23:59 local
    ["2026-12-10T00:00:00Z", "2026-12-10", "2026-12", 720, 4], // Thu noon
    ["2026-12-31T12:00:00Z", "2027-01-01", "2027-01", 0, 5], // year/month rollover
    ["2026-11-30T12:00:00Z", "2026-12-01", "2026-12", 0, 2], // month rollover
    ["2026-12-13T11:30:00Z", "2026-12-13", "2026-12", 1410, 0], // Sunday 23:30
  ])("%s", (iso, date, month, minuteOfDay, weekday) => {
    expect(fijiLocal(Date.parse(iso))).toEqual({ date, month, minuteOfDay, weekday });
  });

  it("rejects non-finite instants", () => {
    expect(() => fijiLocal(NaN)).toThrow(RangeError);
  });
});
