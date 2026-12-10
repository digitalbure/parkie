import { describe, expect, it } from "vitest";
import { resolveRules, validateRateTable } from "./rate-table";
import type { RateBand, RateTable } from "./types";

const allDay = (rateCents: number): RateBand[] => [{ startMinute: 0, endMinute: 1440, rateCents }];

const makeTable = (over: Partial<RateTable> = {}): RateTable => ({
  id: "rt",
  operatorId: "op1",
  version: 1,
  effectiveFrom: 0,
  billing: { mode: "perUnit", unitMinutes: 60 },
  bands: allDay(150),
  freeMinutes: 0,
  ...over,
});

const codes = (t: RateTable) => validateRateTable(t).map((i) => i.code);

describe("validateRateTable", () => {
  it("accepts a simple valid table", () => {
    expect(validateRateTable(makeTable())).toEqual([]);
  });

  it("accepts split bands that tile the day", () => {
    const bands: RateBand[] = [
      { startMinute: 0, endMinute: 480, rateCents: 100 },
      { startMinute: 480, endMinute: 1440, rateCents: 200 },
    ];
    expect(validateRateTable(makeTable({ bands }))).toEqual([]);
  });

  it("accepts weekday-specific bands that cover every weekday between them", () => {
    const bands: RateBand[] = [
      { days: [1, 2, 3, 4, 5], startMinute: 0, endMinute: 1440, rateCents: 200 },
      { days: [0, 6], startMinute: 0, endMinute: 1440, rateCents: 100 },
    ];
    expect(validateRateTable(makeTable({ bands }))).toEqual([]);
  });

  it.each<[string, Partial<RateTable>, string]>([
    ["no bands", { bands: [] }, "NO_BANDS"],
    ["gap in the day", { bands: [{ startMinute: 0, endMinute: 600, rateCents: 1 }] }, "BAND_GAP"],
    [
      "overlapping bands",
      {
        bands: [
          { startMinute: 0, endMinute: 800, rateCents: 1 },
          { startMinute: 700, endMinute: 1440, rateCents: 1 },
        ],
      },
      "BAND_OVERLAP",
    ],
    [
      "weekend not covered",
      { bands: [{ days: [1, 2, 3, 4, 5], startMinute: 0, endMinute: 1440, rateCents: 1 }] },
      "BAND_GAP",
    ],
    [
      "band crossing midnight",
      { bands: [{ startMinute: 1200, endMinute: 1500, rateCents: 1 }] },
      "BAND_RANGE",
    ],
    ["empty band", { bands: [{ startMinute: 60, endMinute: 60, rateCents: 1 }] }, "BAND_RANGE"],
    [
      "negative start",
      { bands: [{ startMinute: -1, endMinute: 1440, rateCents: 1 }] },
      "BAND_RANGE",
    ],
    [
      "fractional minute",
      { bands: [{ startMinute: 0.5, endMinute: 1440, rateCents: 1 }] },
      "BAND_RANGE",
    ],
    ["negative rate", { bands: allDay(-1) }, "BAND_RATE"],
    ["fractional rate", { bands: allDay(1.5) }, "BAND_RATE"],
    [
      "invalid weekday",
      { bands: [{ days: [7 as 0], startMinute: 0, endMinute: 1440, rateCents: 1 }] },
      "BAND_DAYS",
    ],
    [
      "empty days list",
      { bands: [{ days: [], startMinute: 0, endMinute: 1440, rateCents: 1 }] },
      "BAND_DAYS",
    ],
    ["zero unit", { billing: { mode: "perUnit", unitMinutes: 0 } }, "INVALID_UNIT"],
    ["fractional unit", { billing: { mode: "perUnit", unitMinutes: 7.5 } }, "INVALID_UNIT"],
    ["negative free minutes", { freeMinutes: -1 }, "FREE_MINUTES"],
    ["min above max", { minStayMinutes: 120, maxStayMinutes: 60 }, "STAY_RANGE"],
    ["zero max stay", { maxStayMinutes: 0 }, "STAY_RANGE"],
    ["fractional min stay", { minStayMinutes: 1.5 }, "STAY_RANGE"],
    ["negative cap", { dailyCapCents: -5 }, "DAILY_CAP"],
  ])("flags %s", (_name, over, code) => {
    expect(codes(makeTable(over))).toContain(code);
  });

  it("validates class overrides as the effective rules they produce", () => {
    const table = makeTable({
      classOverrides: { van: { bands: [{ startMinute: 0, endMinute: 100, rateCents: 1 }] } },
    });
    const issues = validateRateTable(table);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: "BAND_GAP", path: "classOverrides.van.bands" });
  });

  it("catches a class override that makes min exceed max", () => {
    const table = makeTable({
      maxStayMinutes: 60,
      classOverrides: { taxi: { minStayMinutes: 90 } },
    });
    expect(validateRateTable(table).map((i) => i.path)).toEqual(["classOverrides.taxi"]);
  });
});

describe("resolveRules", () => {
  const table = makeTable({
    dailyCapCents: 1000,
    maxStayMinutes: 600,
    classOverrides: { van: { dailyCapCents: 2000, freeMinutes: 15 } },
  });

  it("returns the table's own rules when there is no override", () => {
    expect(resolveRules(table, "car")).toMatchObject({
      dailyCapCents: 1000,
      freeMinutes: 0,
      maxStayMinutes: 600,
    });
  });

  it("replaces only the fields the override sets", () => {
    const van = resolveRules(table, "van");
    expect(van).toMatchObject({ dailyCapCents: 2000, freeMinutes: 15, maxStayMinutes: 600 });
    expect(van.bands).toBe(table.bands);
  });
});
