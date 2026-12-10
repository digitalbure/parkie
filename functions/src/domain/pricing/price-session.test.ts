import { describe, expect, it } from "vitest";
import { priceSession } from "./price-session";
import type { PriceInput, RateBand, RateTable } from "./types";

/** Instant for a Fiji local wall-clock time (UTC+12). 2026-12-10 is a Thursday. */
const at = (local: string): number => Date.parse(`${local}:00+12:00`);

const allDay = (rateCents: number): RateBand[] => [{ startMinute: 0, endMinute: 1440, rateCents }];

const makeTable = (over: Partial<RateTable> = {}): RateTable => ({
  id: "rt-city",
  operatorId: "op1",
  version: 3,
  effectiveFrom: 0,
  billing: { mode: "perUnit", unitMinutes: 60 },
  bands: allDay(150), // FJ$1.50 per hour
  freeMinutes: 0,
  ...over,
});

const price = (table: RateTable, durationMinutes: number, start = "2026-12-10T09:00", extra = {}) =>
  priceSession({
    table,
    vehicleClass: "car",
    startMs: at(start),
    durationMinutes,
    ...extra,
  } as PriceInput);

const total = (table: RateTable, durationMinutes: number, start?: string, extra?: object) => {
  const r = price(table, durationMinutes, start, extra);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.quote.totalCents;
};

describe("per-hour billing: every started hour is charged in full", () => {
  it.each([
    [1, 150],
    [59, 150],
    [60, 150],
    [61, 300],
    [120, 300],
    [121, 450],
    [480, 1200],
  ])("%d min -> %d cents", (minutes, expected) => {
    expect(total(makeTable(), minutes)).toBe(expected);
  });
});

describe("per part-hour blocks (15 min at 50c)", () => {
  const table = makeTable({ billing: { mode: "perUnit", unitMinutes: 15 }, bands: allDay(50) });
  it.each([
    [1, 50],
    [15, 50],
    [16, 100],
    [45, 150],
    [46, 200],
  ])("%d min -> %d cents", (minutes, expected) => {
    expect(total(table, minutes)).toBe(expected);
  });
  it("reports the started blocks", () => {
    const r = price(table, 16);
    expect(r.ok && r.quote.billedUnits).toBe(2);
  });
});

describe("free first X minutes (30 free, FJ$1.50/h)", () => {
  const table = makeTable({ freeMinutes: 30 });
  it.each([
    [1, 0],
    [29, 0],
    [30, 0], // inside the free period exactly
    [31, 150], // 1 billable minute -> a started hour
    [90, 150], // 60 billable minutes
    [91, 300],
  ])("%d min -> %d cents", (minutes, expected) => {
    expect(total(table, minutes)).toBe(expected);
  });

  it("reports free and billable minutes", () => {
    const r = price(table, 90);
    expect(r.ok && [r.quote.freeMinutes, r.quote.billableMinutes]).toEqual([30, 60]);
    const short = price(table, 10);
    expect(short.ok && [short.quote.freeMinutes, short.quote.billableMinutes]).toEqual([10, 0]);
  });
});

describe("daily cap (FJ$12 per Fiji calendar day)", () => {
  const table = makeTable({ dailyCapCents: 1200 });
  it.each([
    [480, 1200], // 8 h = exactly the cap
    [481, 1200], // 9 started hours = 1350 uncapped
    [720, 1200],
  ])("%d min same day -> %d", (minutes, expected) => {
    expect(total(table, minutes, "2026-12-10T00:00")).toBe(expected);
  });

  it("flags the capped day and keeps the uncapped figure", () => {
    const r = price(table, 600, "2026-12-10T00:00");
    expect(r.ok && r.quote.days).toEqual([
      { date: "2026-12-10", uncappedCents: 1500, cents: 1200, capped: true },
    ]);
  });

  it("applies the cap per calendar day across midnight", () => {
    // 20:00 -> 06:00 next day: 4 units on day 1 (600) + 6 units on day 2 (900).
    const r = price(table, 600, "2026-12-10T20:00");
    expect(r.ok && r.quote.totalCents).toBe(1500);
    expect(r.ok && r.quote.days.map((d) => [d.date, d.cents])).toEqual([
      ["2026-12-10", 600],
      ["2026-12-11", 900],
    ]);
  });

  it("caps each day separately", () => {
    const small = makeTable({ dailyCapCents: 800 });
    const r = price(small, 600, "2026-12-10T20:00");
    expect(r.ok && r.quote.days.map((d) => [d.date, d.cents, d.capped])).toEqual([
      ["2026-12-10", 600, false],
      ["2026-12-11", 800, true],
    ]);
    expect(r.ok && r.quote.totalCents).toBe(1400);
  });

  it("charges multi-day stays day by day", () => {
    // 48 h from midnight: two full capped days.
    expect(total(table, 48 * 60, "2026-12-10T00:00")).toBe(2400);
  });

  it("uses the Fiji day boundary, not UTC", () => {
    // 11:30 UTC is 23:30 Fiji on the 10th; the hour starting 00:30 Fiji falls on the 11th.
    const r = price(makeTable({ dailyCapCents: 100 }), 120, "2026-12-10T23:30");
    expect(r.ok && r.quote.days.map((d) => [d.date, d.cents])).toEqual([
      ["2026-12-10", 100],
      ["2026-12-11", 100],
    ]);
  });
});

describe("minimum stay = minimum billed duration", () => {
  const table = makeTable({
    billing: { mode: "perUnit", unitMinutes: 15 },
    bands: allDay(50),
    minStayMinutes: 60,
  });
  it.each([
    [1, 200],
    [10, 200],
    [60, 200],
    [61, 250],
  ])("%d min -> %d cents", (minutes, expected) => {
    expect(total(table, minutes)).toBe(expected);
  });

  it("is applied before the free period, which still wins for short stays", () => {
    const withFree = makeTable({ ...table, freeMinutes: 30 });
    expect(total(withFree, 20)).toBe(0); // inside the free period: nothing to pay
    expect(total(withFree, 40)).toBe(100); // raised to 60, minus 30 free = 30 min = 2 blocks
    expect(total(withFree, 70)).toBe(150); // 40 billable = 3 blocks
  });
});

describe("maximum stay = request rejected", () => {
  const table = makeTable({ maxStayMinutes: 240 });
  it("allows the maximum itself", () => {
    expect(total(table, 240)).toBe(600);
  });
  it("rejects anything longer", () => {
    const r = price(table, 241);
    expect(r).toMatchObject({ ok: false, error: { code: "MAX_STAY_EXCEEDED" } });
  });
});

describe("time-of-day and weekday bands (rate fixed by the band in force when a block starts)", () => {
  // Weekdays 08:00-17:00 peak FJ$2.00/h; all other times FJ$1.00/h.
  const weekdays = [1, 2, 3, 4, 5] as const;
  const bands: RateBand[] = [
    { days: weekdays, startMinute: 0, endMinute: 480, rateCents: 100 },
    { days: weekdays, startMinute: 480, endMinute: 1020, rateCents: 200 },
    { days: weekdays, startMinute: 1020, endMinute: 1440, rateCents: 100 },
    { days: [0, 6], startMinute: 0, endMinute: 1440, rateCents: 100 },
  ];
  const table = makeTable({ bands });

  it.each([
    ["Thu 07:00 for 3 h: 07:00 off-peak, 08:00 + 09:00 peak", "2026-12-10T07:00", 180, 500],
    ["Thu 07:30 for 1 h: the single block starts off-peak", "2026-12-10T07:30", 60, 100],
    ["Thu 16:30 for 1 h: the block starts in peak", "2026-12-10T16:30", 60, 200],
    ["Thu 16:59 for 2 h: peak block then off-peak block", "2026-12-10T16:59", 120, 300],
    ["Sat 09:00 for 3 h: weekend is flat", "2026-12-12T09:00", 180, 300],
    ["Sun 09:00 for 1 h", "2026-12-13T09:00", 60, 100],
    ["Fri 23:00 for 2 h: Friday off-peak then Saturday", "2026-12-11T23:00", 120, 200],
  ])("%s", (_name, start, minutes, expected) => {
    expect(total(table, minutes, start)).toBe(expected);
  });

  it("supports a free overnight band", () => {
    const night = makeTable({
      bands: [
        { startMinute: 0, endMinute: 360, rateCents: 0 },
        { startMinute: 360, endMinute: 1440, rateCents: 150 },
      ],
    });
    expect(total(night, 180, "2026-12-10T01:00")).toBe(0);
    expect(total(night, 120, "2026-12-10T05:00")).toBe(150); // 05:00 free, 06:00 charged
  });
});

describe("pro-rata billing (cents per hour, rounded half-up once per day)", () => {
  const table = makeTable({ billing: { mode: "proRata" } }); // 150 c/h = 2.5 c/min
  it.each([
    [1, 3], // 2.5 -> 3
    [2, 5],
    [7, 18], // 17.5 -> 18
    [20, 50],
    [30, 75],
    [60, 150],
    [90, 225],
    [61, 153], // 152.5 -> 153
  ])("%d min -> %d cents", (minutes, expected) => {
    expect(total(table, minutes)).toBe(expected);
  });

  it("applies the free period before pro-rating", () => {
    expect(total({ ...table, freeMinutes: 30 }, 45)).toBe(38); // 15 min = 37.5 -> 38
    expect(total({ ...table, freeMinutes: 30 }, 30)).toBe(0);
  });

  it("splits the minute-by-minute charge at band boundaries", () => {
    const banded = makeTable({
      billing: { mode: "proRata" },
      bands: [
        { startMinute: 0, endMinute: 480, rateCents: 100 },
        { startMinute: 480, endMinute: 1440, rateCents: 200 },
      ],
    });
    // 07:30-08:30: 30 min at 100 c/h + 30 min at 200 c/h = 50 + 100.
    expect(total(banded, 60, "2026-12-10T07:30")).toBe(150);
  });

  it("rounds each calendar day separately", () => {
    const hundred = makeTable({ billing: { mode: "proRata" }, bands: allDay(100) });
    // 23:59 for 2 min: 1 min each side of midnight. 100/60 = 1.67 -> 2 per day = 4 (not 3).
    const r = price(hundred, 2, "2026-12-10T23:59");
    expect(r.ok && r.quote.totalCents).toBe(4);
    expect(r.ok && r.quote.days.map((d) => d.cents)).toEqual([2, 2]);
  });

  it("applies the daily cap after rounding", () => {
    const capped = makeTable({ billing: { mode: "proRata" }, dailyCapCents: 1200 });
    expect(total(capped, 600, "2026-12-10T00:00")).toBe(1200); // 1500 uncapped
  });

  it("has no billed-unit count", () => {
    const r = price(table, 10);
    expect(r.ok && r.quote.billedUnits).toBeUndefined();
  });
});

describe("vehicle class overrides replace the table's fields for that class", () => {
  const table = makeTable({
    dailyCapCents: 1200,
    classOverrides: {
      van: { bands: allDay(300), dailyCapCents: 2000 },
      motorcycle: { freeMinutes: 60 },
    },
  });
  const run = (vehicleClass: PriceInput["vehicleClass"], minutes: number) => {
    const r = priceSession({
      table,
      vehicleClass,
      startMs: at("2026-12-10T00:00"),
      durationMinutes: minutes,
    });
    if (!r.ok) throw new Error(r.error.code);
    return r.quote.totalCents;
  };

  it.each([
    ["car", 120, 300],
    ["van", 120, 600],
    ["van", 600, 2000], // van cap, not the car cap
    ["car", 600, 1200],
    ["motorcycle", 60, 0], // one free hour
    ["motorcycle", 120, 150],
    ["taxi", 120, 300], // no override: table default
  ] as const)("%s %d min -> %d", (cls, minutes, expected) => {
    expect(run(cls, minutes)).toBe(expected);
  });
});

describe("gated car parks: settle-in buffer and free period", () => {
  it.each([
    // [free, settleIn, minutes, expected]
    [0, 3, 3, 0], // inside the buffer
    [0, 3, 4, 150], // 1 billable minute
    [30, 3, 30, 0], // free period covers the buffer
    [30, 3, 31, 150],
    [2, 3, 3, 0], // buffer longer than the free period wins
    [2, 3, 63, 150],
  ])("free=%d settleIn=%d %d min -> %d", (free, settleIn, minutes, expected) => {
    expect(
      total(makeTable({ freeMinutes: free }), minutes, undefined, { settleInMinutes: settleIn }),
    ).toBe(expected);
  });
});

describe("quote metadata (the applied version is stored with the session)", () => {
  it("includes table id, version and class", () => {
    const r = price(makeTable(), 60);
    expect(r).toMatchObject({
      ok: true,
      quote: {
        rateTableId: "rt-city",
        rateTableVersion: 3,
        vehicleClass: "car",
        durationMinutes: 60,
      },
    });
  });
});

describe("input validation", () => {
  it.each([0, -5, 1.5, NaN, Infinity])("rejects duration %s", (d) => {
    expect(price(makeTable(), d)).toMatchObject({ ok: false, error: { code: "INVALID_DURATION" } });
  });
  it("rejects an invalid start instant", () => {
    const r = priceSession({
      table: makeTable(),
      vehicleClass: "car",
      startMs: NaN,
      durationMinutes: 5,
    });
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_DURATION" } });
  });
  it("rejects a negative settle-in buffer", () => {
    expect(price(makeTable(), 5, undefined, { settleInMinutes: -1 })).toMatchObject({
      ok: false,
      error: { code: "INVALID_DURATION" },
    });
  });
  it("refuses to price with an invalid rate table", () => {
    const r = price(makeTable({ bands: [] }), 60);
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_RATE_TABLE" } });
  });
});
