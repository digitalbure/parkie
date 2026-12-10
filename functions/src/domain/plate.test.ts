import { describe, expect, it } from "vitest";
import { normalisePlate, platesEqual, toPlate, validatePlate } from "./plate";

describe("normalisePlate", () => {
  it.each([
    ["LT1234", "LT1234"],
    ["lt1234", "LT1234"],
    ["LT 1234", "LT1234"],
    ["LT-1234", "LT1234"],
    ["  lt - 12 34 ", "LT1234"],
    ["LT–1234", "LT1234"], // en dash
    ["LT−1234", "LT1234"], // minus sign
    ["LT 1234", "LT1234"], // no-break space
    ["ＬＴ１２３４", "LT1234"], // full-width
    ["", ""],
  ])("%j -> %j", (raw, expected) => {
    expect(normalisePlate(raw)).toBe(expected);
  });

  it("is idempotent", () => {
    for (const raw of ["lt 12-34", "AB-1", "x"]) {
      expect(normalisePlate(normalisePlate(raw))).toBe(normalisePlate(raw));
    }
  });
});

describe("validatePlate (lenient: 2-8 letters/digits)", () => {
  it.each([
    ["LT1234", { ok: true, normalised: "LT1234" }],
    ["lt-12 34", { ok: true, normalised: "LT1234" }],
    ["AB", { ok: true, normalised: "AB" }],
    ["12345678", { ok: true, normalised: "12345678" }],
    ["", { ok: false, reason: "EMPTY" }],
    [" - ", { ok: false, reason: "EMPTY" }],
    ["A", { ok: false, reason: "TOO_SHORT" }],
    ["123456789", { ok: false, reason: "TOO_LONG" }],
    ["LT12!4", { ok: false, reason: "INVALID_CHARACTERS" }],
    ["LT12.4", { ok: false, reason: "INVALID_CHARACTERS" }],
    ["LßT12", { ok: false, reason: "INVALID_CHARACTERS" }], // ß must not become SS
    ["ÉT123", { ok: false, reason: "INVALID_CHARACTERS" }],
  ])("%j", (raw, expected) => {
    expect(validatePlate(raw)).toEqual(expected);
  });
});

describe("toPlate", () => {
  it("keeps the original for display and the normalised form as identity", () => {
    expect(toPlate("  lt  12-34 ")).toEqual({
      ok: true,
      plate: { normalised: "LT1234", display: "lt 12-34" },
    });
  });
  it("propagates validation failures", () => {
    expect(toPlate("!")).toEqual({ ok: false, reason: "INVALID_CHARACTERS" });
  });
});

describe("platesEqual", () => {
  it.each([
    ["LT1234", "lt 12-34", true],
    ["LT1234", "LT1235", false],
  ])("%s vs %s", (a, b, expected) => {
    expect(platesEqual(a, b)).toBe(expected);
  });
});
