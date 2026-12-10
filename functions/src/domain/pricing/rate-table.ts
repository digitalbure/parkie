import { isCents } from "../money";
import { MINUTES_PER_DAY, type Weekday } from "../time";
import type { RateBand, RateRules, RateTable, RateTableIssue, VehicleClass } from "./types";

const ALL_DAYS: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6];

/** The rules that apply to a vehicle class: class override fields replace the table's own. */
export function resolveRules(table: RateTable, vehicleClass: VehicleClass): RateRules {
  const base: RateRules = {
    bands: table.bands,
    freeMinutes: table.freeMinutes,
    ...(table.minStayMinutes !== undefined && { minStayMinutes: table.minStayMinutes }),
    ...(table.maxStayMinutes !== undefined && { maxStayMinutes: table.maxStayMinutes }),
    ...(table.dailyCapCents !== undefined && { dailyCapCents: table.dailyCapCents }),
  };
  const override = table.classOverrides?.[vehicleClass];
  if (!override) return base;
  const merged: RateRules = { ...base };
  if (override.bands !== undefined) merged.bands = override.bands;
  if (override.freeMinutes !== undefined) merged.freeMinutes = override.freeMinutes;
  if (override.minStayMinutes !== undefined) merged.minStayMinutes = override.minStayMinutes;
  if (override.maxStayMinutes !== undefined) merged.maxStayMinutes = override.maxStayMinutes;
  if (override.dailyCapCents !== undefined) merged.dailyCapCents = override.dailyCapCents;
  return merged;
}

function isNonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function validateRules(rules: RateRules, path: string, issues: RateTableIssue[]): void {
  const add = (code: RateTableIssue["code"], p: string, message: string) =>
    issues.push({ code, path: p, message });

  if (rules.bands.length === 0) add("NO_BANDS", `${path}.bands`, "at least one band is required");

  // Per-weekday minute coverage: every minute of every day must be covered exactly once, so a price
  // is always defined and never ambiguous. Free overnight = an explicit band with rateCents 0.
  const cover = ALL_DAYS.map(() => new Uint8Array(MINUTES_PER_DAY));
  let allUsable = true;
  rules.bands.forEach((band: RateBand, i) => {
    const bp = `${path}.bands[${i}]`;
    let usable = true;
    if (!isCents(band.rateCents)) {
      add("BAND_RATE", bp, "rateCents must be a non-negative integer");
    }
    if (
      !Number.isInteger(band.startMinute) ||
      !Number.isInteger(band.endMinute) ||
      band.startMinute < 0 ||
      band.endMinute > MINUTES_PER_DAY ||
      band.startMinute >= band.endMinute
    ) {
      add(
        "BAND_RANGE",
        bp,
        "need 0 <= startMinute < endMinute <= 1440 (bands may not cross midnight)",
      );
      usable = false;
    }
    const days = band.days ?? ALL_DAYS;
    if (days.length === 0 || days.some((d) => !ALL_DAYS.includes(d))) {
      add("BAND_DAYS", bp, "days must be a non-empty list of weekdays 0-6");
      usable = false;
    }
    if (!usable) {
      allUsable = false;
      return;
    }
    for (const d of days) {
      const row = cover[d];
      if (!row) continue;
      for (let m = band.startMinute; m < band.endMinute; m++) row[m] = (row[m] ?? 0) + 1;
    }
  });
  // Coverage is only meaningful when every band is individually well-formed. Report each kind of
  // problem once, listing the affected weekdays, rather than once per weekday.
  if (rules.bands.length > 0 && allUsable) {
    const overlapDays: number[] = [];
    const gapDays: number[] = [];
    let overlapAt = -1;
    let gapAt = -1;
    ALL_DAYS.forEach((d) => {
      const row = cover[d];
      if (!row) return;
      const overlap = row.findIndex((c) => c > 1);
      const gap = row.findIndex((c) => c === 0);
      if (overlap >= 0) {
        overlapDays.push(d);
        if (overlapAt < 0) overlapAt = overlap;
      }
      if (gap >= 0) {
        gapDays.push(d);
        if (gapAt < 0) gapAt = gap;
      }
    });
    if (overlapDays.length > 0) {
      add(
        "BAND_OVERLAP",
        `${path}.bands`,
        `bands overlap on weekday(s) ${overlapDays.join(",")} (first at minute ${overlapAt})`,
      );
    }
    if (gapDays.length > 0) {
      add(
        "BAND_GAP",
        `${path}.bands`,
        `no band covers weekday(s) ${gapDays.join(",")} (first gap at minute ${gapAt})`,
      );
    }
  }

  if (!isNonNegInt(rules.freeMinutes)) {
    add("FREE_MINUTES", `${path}.freeMinutes`, "freeMinutes must be a non-negative integer");
  }
  const { minStayMinutes: min, maxStayMinutes: max } = rules;
  if (min !== undefined && !isNonNegInt(min)) {
    add("STAY_RANGE", `${path}.minStayMinutes`, "minStayMinutes must be a non-negative integer");
  }
  if (max !== undefined && !(isNonNegInt(max) && max >= 1)) {
    add("STAY_RANGE", `${path}.maxStayMinutes`, "maxStayMinutes must be a positive integer");
  }
  if (min !== undefined && max !== undefined && isNonNegInt(min) && isNonNegInt(max) && min > max) {
    add("STAY_RANGE", `${path}`, "minStayMinutes may not exceed maxStayMinutes");
  }
  if (rules.dailyCapCents !== undefined && !isCents(rules.dailyCapCents)) {
    add("DAILY_CAP", `${path}.dailyCapCents`, "dailyCapCents must be a non-negative integer");
  }
}

/** Structural checks the rate builder runs before a table can be published. Empty = valid. */
export function validateRateTable(table: RateTable): RateTableIssue[] {
  const issues: RateTableIssue[] = [];
  if (
    table.billing.mode === "perUnit" &&
    !(Number.isSafeInteger(table.billing.unitMinutes) && table.billing.unitMinutes >= 1)
  ) {
    issues.push({
      code: "INVALID_UNIT",
      path: "billing.unitMinutes",
      message: "unitMinutes must be a positive integer",
    });
  }
  validateRules(resolveRules({ ...table, classOverrides: undefined }, "car"), "base", issues);
  // An override is validated as the effective rules it produces (override fields over the base).
  for (const [cls, override] of Object.entries(table.classOverrides ?? {})) {
    if (!override) continue;
    validateRules(resolveRules(table, cls as VehicleClass), `classOverrides.${cls}`, issues);
  }
  return issues;
}
