import type { Cents } from "../money";
import type { Weekday } from "../time";
import type { Versioned } from "../versioning";

/**
 * Vehicle classes: §8 (rate builder: car, taxi, van, motorcycle) and §8.2 (fleet: car, van, light
 * truck, heavy truck). The union of both lists is supported.
 */
export const VEHICLE_CLASSES = [
  "car",
  "taxi",
  "van",
  "motorcycle",
  "lightTruck",
  "heavyTruck",
] as const;
export type VehicleClass = (typeof VEHICLE_CLASSES)[number];

/**
 * A time-of-day / weekday band. Bands never cross midnight (use two bands); `endMinute` is exclusive
 * (1440 = end of day). `days` omitted means every day. All times are Fiji local time.
 */
export interface RateBand {
  days?: readonly Weekday[];
  startMinute: number;
  endMinute: number;
  /** perUnit billing: cents per unit. proRata billing: cents per hour. */
  rateCents: Cents;
}

/**
 * - `perUnit`: time is billed in blocks of `unitMinutes` (60 = "per hour"; 15 = "per part-hour"
 *   blocks). Every STARTED block is charged in full, at the rate of the band in force when the
 *   block starts.
 * - `proRata`: every minute is charged at rateCents/60 and the day's total is rounded half-up once.
 */
export type Billing = { mode: "perUnit"; unitMinutes: number } | { mode: "proRata" };

/** The part of a rate table a vehicle class may override wholesale. */
export interface RateRules {
  bands: readonly RateBand[];
  /** First X minutes free, counted from the start. 0 = none. */
  freeMinutes: number;
  /** Minimum billed duration. */
  minStayMinutes?: number;
  /** Longest purchasable stay; longer requests are rejected. */
  maxStayMinutes?: number;
  /** Maximum charge per Fiji calendar day. */
  dailyCapCents?: Cents;
}

export interface RateTable extends Versioned, RateRules {
  id: string;
  operatorId: string;
  billing: Billing;
  /** Fields set here replace the table's own for that class (e.g. commercial rates, §8.2). */
  classOverrides?: Partial<Record<VehicleClass, Partial<RateRules>>>;
}

export interface RateTableIssue {
  code:
    | "INVALID_UNIT"
    | "NO_BANDS"
    | "BAND_RANGE"
    | "BAND_RATE"
    | "BAND_DAYS"
    | "BAND_OVERLAP"
    | "BAND_GAP"
    | "FREE_MINUTES"
    | "STAY_RANGE"
    | "DAILY_CAP";
  /** e.g. `base.bands[2]` or `classOverrides.van.bands`. */
  path: string;
  message: string;
}

export interface PriceInput {
  table: RateTable;
  vehicleClass: VehicleClass;
  /** Start of the chargeable period, UTC epoch ms. */
  startMs: number;
  /** Whole minutes requested, >= 1. */
  durationMinutes: number;
  /**
   * Gated car parks (§4.8/§23.1): billing starts after this settle-in buffer, while the free period
   * counts from entry. The effective free time is max(freeMinutes, settleInMinutes).
   */
  settleInMinutes?: number;
}

export interface DayCharge {
  /** Fiji local date, `YYYY-MM-DD`. */
  date: string;
  /** Charge before the daily cap. */
  uncappedCents: Cents;
  /** Charge after the daily cap. */
  cents: Cents;
  capped: boolean;
}

export interface PriceQuote {
  totalCents: Cents;
  durationMinutes: number;
  /** Free minutes actually granted: min(free period, duration). */
  freeMinutes: number;
  /** Minutes charged, after free period and minimum stay. */
  billableMinutes: number;
  /** perUnit billing only: number of started blocks charged. */
  billedUnits?: number;
  days: DayCharge[];
  /** Stored on the session so the applied version is always known. */
  rateTableId: string;
  rateTableVersion: number;
  vehicleClass: VehicleClass;
}

export type PriceErrorCode = "INVALID_DURATION" | "MAX_STAY_EXCEEDED" | "INVALID_RATE_TABLE";

export type PriceResult =
  | { ok: true; quote: PriceQuote }
  | { ok: false; error: { code: PriceErrorCode; message: string; issues?: RateTableIssue[] } };
