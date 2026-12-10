/**
 * Money (CLAUDE.md): integer cents in FJD, never floats.
 *
 * Rounding rule: when a division is needed (pro-rata pricing, percentage escalation) the result is
 * rounded HALF UP to the nearest cent. All amounts handled here are non-negative.
 */

export type Cents = number;

export const CURRENCY = "FJD" as const;

export function isCents(n: unknown): n is Cents {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

export function assertCents(n: unknown, label = "amount"): asserts n is Cents {
  if (!isCents(n)) throw new RangeError(`${label} must be a non-negative integer number of cents`);
}

function assertSafe(n: number, label: string): void {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} exceeds the safe integer range`);
}

/** round-half-up(numerator / denominator) using integer arithmetic only. */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  assertCents(numerator, "numerator");
  if (!Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new RangeError("denominator must be a positive integer");
  }
  const doubled = 2 * numerator + denominator;
  assertSafe(doubled, "intermediate value");
  return Math.floor(doubled / (2 * denominator));
}

/** round-half-up(amount * numerator / denominator). */
export function mulDivRoundHalfUp(amount: Cents, numerator: number, denominator: number): Cents {
  assertCents(amount);
  assertCents(numerator, "numerator");
  const product = amount * numerator;
  assertSafe(product, "product");
  return divRoundHalfUp(product, denominator);
}

/** `percent` of `amount`, e.g. percentOf(1000, 50) = 500. Integer percentages only. */
export function percentOf(amount: Cents, percent: number): Cents {
  return mulDivRoundHalfUp(amount, percent, 100);
}

/** amount + percent%: the escalation rule (+50%). */
export function addPercent(amount: Cents, percent: number): Cents {
  return amount + percentOf(amount, percent);
}

export function sumCents(values: readonly Cents[]): Cents {
  let total = 0;
  for (const v of values) {
    assertCents(v);
    total += v;
    assertSafe(total, "sum");
  }
  return total;
}

/** "FJ$5.00", "FJ$1,250.50". Display only: never parse this back. */
export function formatFJD(cents: Cents): string {
  assertCents(cents);
  const dollars = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return `FJ$${dollars.toLocaleString("en-US")}.${rest}`;
}
