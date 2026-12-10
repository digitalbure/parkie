import { assertCents, divRoundHalfUp, sumCents, type Cents } from "../money";
import { MINUTE_MS, fijiLocal, type FijiLocalTime } from "../time";
import { resolveRules, validateRateTable } from "./rate-table";
import type { DayCharge, PriceInput, PriceResult, RateBand } from "./types";

/**
 * Pricing engine (§8 rate builder, §4.8 gated billing). Server-side only: clients never compute prices.
 *
 * Evaluation order:
 *  1. The request is rejected if it exceeds the maximum stay.
 *  2. Free period (counted from the start; for gated lots at least the settle-in buffer). A stay that
 *     fits entirely inside it costs nothing, whatever the minimum stay.
 *  3. Otherwise the stay is raised to the minimum stay, then the free period is taken off the front.
 *  4. The remainder is charged per started block (perUnit) or per minute (proRata), each charge using
 *     the band in force at that moment in Fiji local time.
 *  5. The daily cap applies per Fiji calendar day; a multi-day stay is capped day by day.
 */
export function priceSession(input: PriceInput): PriceResult {
  const { table, vehicleClass, startMs, durationMinutes } = input;

  if (!Number.isSafeInteger(durationMinutes) || durationMinutes < 1) {
    return fail("INVALID_DURATION", "durationMinutes must be a whole number of minutes >= 1");
  }
  if (!Number.isFinite(startMs)) return fail("INVALID_DURATION", "startMs must be a valid instant");
  const settleIn = input.settleInMinutes ?? 0;
  if (!Number.isSafeInteger(settleIn) || settleIn < 0) {
    return fail("INVALID_DURATION", "settleInMinutes must be a non-negative whole number");
  }

  const issues = validateRateTable(table);
  if (issues.length > 0) {
    const error = { code: "INVALID_RATE_TABLE" as const, message: "rate table is invalid", issues };
    return { ok: false, error };
  }

  const rules = resolveRules(table, vehicleClass);
  if (rules.maxStayMinutes !== undefined && durationMinutes > rules.maxStayMinutes) {
    return fail(
      "MAX_STAY_EXCEEDED",
      `${durationMinutes} min exceeds the maximum stay of ${rules.maxStayMinutes} min`,
    );
  }

  const freeMinutes = Math.min(Math.max(rules.freeMinutes, settleIn), durationMinutes);
  const meta = {
    durationMinutes,
    freeMinutes,
    rateTableId: table.id,
    rateTableVersion: table.version,
    vehicleClass,
  };
  const effectiveFree = Math.max(rules.freeMinutes, settleIn);
  if (durationMinutes <= effectiveFree) {
    return { ok: true, quote: { totalCents: 0, billableMinutes: 0, days: [], ...meta } };
  }

  const billableMinutes = Math.max(durationMinutes, rules.minStayMinutes ?? 0) - effectiveFree;
  const windowStart = startMs + effectiveFree * MINUTE_MS;

  // Charge accumulators per Fiji date, in chronological order.
  const perDay = new Map<string, number>();
  let billedUnits: number | undefined;

  if (table.billing.mode === "perUnit") {
    const unit = table.billing.unitMinutes;
    billedUnits = Math.ceil(billableMinutes / unit);
    for (let i = 0; i < billedUnits; i++) {
      const local = fijiLocal(windowStart + i * unit * MINUTE_MS);
      const band = bandAt(rules.bands, local);
      perDay.set(local.date, (perDay.get(local.date) ?? 0) + band.rateCents);
    }
  } else {
    // Accumulate cent-minutes (cents/hour x minutes); divide by 60 once per day.
    let remaining = billableMinutes;
    let t = windowStart;
    while (remaining > 0) {
      const local = fijiLocal(t);
      const band = bandAt(rules.bands, local);
      const segment = Math.min(remaining, band.endMinute - local.minuteOfDay);
      perDay.set(local.date, (perDay.get(local.date) ?? 0) + segment * band.rateCents);
      t += segment * MINUTE_MS;
      remaining -= segment;
    }
  }

  const days: DayCharge[] = [];
  for (const [date, raw] of perDay) {
    const uncapped: Cents = table.billing.mode === "proRata" ? divRoundHalfUp(raw, 60) : raw;
    assertCents(uncapped);
    const cap = rules.dailyCapCents;
    const capped = cap !== undefined && uncapped > cap;
    days.push({ date, uncappedCents: uncapped, cents: capped ? cap : uncapped, capped });
  }

  return {
    ok: true,
    quote: {
      totalCents: sumCents(days.map((d) => d.cents)),
      billableMinutes,
      ...(billedUnits !== undefined && { billedUnits }),
      days,
      ...meta,
    },
  };
}

function bandAt(bands: readonly RateBand[], local: FijiLocalTime): RateBand {
  const band = bands.find(
    (b) =>
      (b.days === undefined || b.days.includes(local.weekday)) &&
      local.minuteOfDay >= b.startMinute &&
      local.minuteOfDay < b.endMinute,
  );
  // validateRateTable guarantees full coverage, so this is unreachable for validated tables.
  if (!band) throw new Error(`no rate band at ${local.date} minute ${local.minuteOfDay}`);
  return band;
}

function fail(
  code: "INVALID_DURATION" | "MAX_STAY_EXCEEDED",
  message: string,
): { ok: false; error: { code: typeof code; message: string } } {
  return { ok: false, error: { code, message } };
}
