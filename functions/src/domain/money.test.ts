import { describe, expect, it } from "vitest";
import {
  addPercent,
  assertCents,
  divRoundHalfUp,
  formatFJD,
  isCents,
  mulDivRoundHalfUp,
  percentOf,
  sumCents,
} from "./money";

describe("isCents / assertCents", () => {
  it.each([
    [0, true],
    [1, true],
    [Number.MAX_SAFE_INTEGER, true],
    [-1, false],
    [1.5, false],
    [NaN, false],
    [Infinity, false],
    ["100", false],
    [null, false],
    [Number.MAX_SAFE_INTEGER + 1, false],
  ])("%j -> %s", (value, expected) => {
    expect(isCents(value)).toBe(expected);
    if (expected) expect(() => assertCents(value)).not.toThrow();
    else expect(() => assertCents(value)).toThrow(RangeError);
  });
});

describe("divRoundHalfUp", () => {
  it.each([
    [0, 3, 0],
    [1, 3, 0], // 0.33
    [2, 3, 1], // 0.67
    [1, 2, 1], // exactly .5 rounds up
    [3, 2, 2], // 1.5 -> 2
    [5, 2, 3], // 2.5 -> 3
    [4, 2, 2],
    [149, 60, 2], // 2.48 -> 2
    [150, 60, 3], // 2.50 -> 3
    [151, 60, 3],
    [7, 1, 7],
  ])("%d / %d = %d", (n, d, expected) => {
    expect(divRoundHalfUp(n, d)).toBe(expected);
  });

  it.each([0, -1, 1.5, NaN])("rejects denominator %s", (d) => {
    expect(() => divRoundHalfUp(1, d)).toThrow(RangeError);
  });
  it("rejects negative or fractional numerators", () => {
    expect(() => divRoundHalfUp(-1, 2)).toThrow(RangeError);
    expect(() => divRoundHalfUp(0.5, 2)).toThrow(RangeError);
  });
});

describe("percentOf / addPercent (escalation +50%)", () => {
  it.each([
    [1000, 50, 500, 1500],
    [1001, 50, 501, 1502], // 500.5 rounds up
    [1, 50, 1, 2], // 0.5 rounds up
    [0, 50, 0, 0],
    [500, 0, 0, 500],
    [500, 100, 500, 1000],
  ])("%d at %d%%", (amount, pct, part, total) => {
    expect(percentOf(amount, pct)).toBe(part);
    expect(addPercent(amount, pct)).toBe(total);
  });
});

describe("mulDivRoundHalfUp", () => {
  it("rejects overflow instead of returning a wrong amount", () => {
    expect(() => mulDivRoundHalfUp(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(RangeError);
  });
});

describe("sumCents", () => {
  it("sums and handles empty", () => {
    expect(sumCents([])).toBe(0);
    expect(sumCents([150, 250, 1])).toBe(401);
  });
  it("rejects non-cents entries", () => {
    expect(() => sumCents([1, 1.5])).toThrow(RangeError);
  });
});

describe("formatFJD", () => {
  it.each([
    [0, "FJ$0.00"],
    [5, "FJ$0.05"],
    [150, "FJ$1.50"],
    [500, "FJ$5.00"],
    [1200, "FJ$12.00"],
    [123456, "FJ$1,234.56"],
  ])("%d -> %s", (cents, expected) => {
    expect(formatFJD(cents)).toBe(expected);
  });
});
