import { describe, expect, it } from "vitest";
import { endOfWorkingDay, fijiLocal } from "./time";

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

describe("endOfWorkingDay", () => {
  const end = (iso: string, days: number) => fijiLocal(endOfWorkingDay(Date.parse(iso), days));
  it.each([
    // 2026-12-10 is a Thursday (Fiji). 10 working days later is Thursday 2026-12-24.
    ["Thursday + 10", "2026-12-10T09:00:00+12:00", 10, "2026-12-24"],
    ["Friday + 1 skips the weekend", "2026-12-11T09:00:00+12:00", 1, "2026-12-14"],
    ["Saturday + 1 is Monday", "2026-12-12T09:00:00+12:00", 1, "2026-12-14"],
    ["Sunday + 5 is Friday", "2026-12-13T09:00:00+12:00", 5, "2026-12-18"],
    ["zero days is the same day", "2026-12-10T09:00:00+12:00", 0, "2026-12-10"],
  ])("%s", (_n, iso, days, date) => {
    expect(end(iso, days).date).toBe(date);
  });
  it("lands on the last millisecond of the day", () => {
    const t = endOfWorkingDay(Date.parse("2026-12-10T09:00:00+12:00"), 3);
    expect(fijiLocal(t).minuteOfDay).toBe(1439);
    expect(fijiLocal(t + 1).date).not.toBe(fijiLocal(t).date);
  });
  it("rejects a negative or fractional count", () => {
    expect(() => endOfWorkingDay(0, -1)).toThrow(RangeError);
    expect(() => endOfWorkingDay(0, 1.5)).toThrow(RangeError);
  });
});
