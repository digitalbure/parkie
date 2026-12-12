/**
 * Time helpers. Instants are UTC epoch milliseconds everywhere in the domain (CLAUDE.md: times stored
 * as UTC, displayed in Pacific/Fiji). Calendar logic (daily caps, time-of-day bands, monthly counts)
 * uses Fiji local time, derived with Intl so no timezone library is needed.
 *
 * Assumption: Fiji's UTC offset does not change inside a single pricing segment (it currently
 * observes no daylight saving).
 */

export const FIJI_TZ = "Pacific/Fiji";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const MINUTES_PER_DAY = 24 * 60;

/** 0 = Sunday … 6 = Saturday, in Fiji local time. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface FijiLocalTime {
  /** Local calendar date, `YYYY-MM-DD`. */
  date: string;
  /** Local calendar month, `YYYY-MM`. */
  month: string;
  /** Minutes since local midnight, 0–1439. */
  minuteOfDay: number;
  weekday: Weekday;
}

const WEEKDAYS: Record<string, Weekday> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: FIJI_TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});

export function fijiLocal(ms: number): FijiLocalTime {
  if (!Number.isFinite(ms)) throw new RangeError("instant must be a finite number of milliseconds");
  const parts: Record<string, string> = {};
  for (const p of formatter.formatToParts(new Date(ms))) parts[p.type] = p.value;
  const weekday = WEEKDAYS[parts.weekday ?? ""];
  if (weekday === undefined) throw new Error("unable to resolve Fiji weekday");
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    month: `${parts.year}-${parts.month}`,
    minuteOfDay: Number(parts.hour) * 60 + Number(parts.minute),
    weekday,
  };
}

/**
 * The end (last millisecond) of the Fiji calendar day that is `days` Monday-to-Friday days after `ms`.
 * Counting starts the day after `ms`; Saturdays and Sundays do not count. No public holidays yet.
 */
export function endOfWorkingDay(ms: number, days: number): number {
  if (!Number.isSafeInteger(days) || days < 0) {
    throw new RangeError("days must be a non-negative whole number");
  }
  let t = ms;
  for (let counted = 0; counted < days;) {
    t += DAY_MS;
    const wd = fijiLocal(t).weekday;
    if (wd >= 1 && wd <= 5) counted += 1;
  }
  const startOfMinute = t - (t % MINUTE_MS);
  return startOfMinute + (MINUTES_PER_DAY - fijiLocal(t).minuteOfDay) * MINUTE_MS - 1;
}
