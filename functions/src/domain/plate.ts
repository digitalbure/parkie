/**
 * Plate identity (design §3A / §7.2, ADR 0001).
 *
 * The normalised plate is the vehicle's identity everywhere: sessions, payments, notices, passes and
 * gate events. The original text is kept separately for display.
 *
 * Fiji plate-format rules are NOT defined in the design doc, so validation is deliberately lenient
 * (2–8 letters/digits). Tighten it only once the real formats are supplied.
 */

export const PLATE_MIN_LENGTH = 2;
export const PLATE_MAX_LENGTH = 8;

/** Whitespace (incl. Unicode spaces), any dash punctuation (Pd) and the minus sign U+2212. */
const SEPARATORS = /[\s\p{Pd}−]+/gu;

/** NFKC folds full-width forms (common from some keyboards/OCR) to ASCII before stripping. */
function stripSeparators(raw: string): string {
  return raw.normalize("NFKC").replace(SEPARATORS, "");
}

/** Uppercase, no spaces or dashes. Does not validate: use {@link validatePlate} for that. */
export function normalisePlate(raw: string): string {
  return stripSeparators(raw).toUpperCase();
}

export type PlateInvalidReason = "EMPTY" | "TOO_SHORT" | "TOO_LONG" | "INVALID_CHARACTERS";

export type PlateValidation =
  { ok: true; normalised: string } | { ok: false; reason: PlateInvalidReason };

export function validatePlate(raw: string): PlateValidation {
  const stripped = stripSeparators(raw);
  if (stripped.length === 0) return { ok: false, reason: "EMPTY" };
  // Check characters before uppercasing so e.g. "ß" can never become "SS".
  if (!/^[A-Za-z0-9]+$/.test(stripped)) return { ok: false, reason: "INVALID_CHARACTERS" };
  if (stripped.length < PLATE_MIN_LENGTH) return { ok: false, reason: "TOO_SHORT" };
  if (stripped.length > PLATE_MAX_LENGTH) return { ok: false, reason: "TOO_LONG" };
  return { ok: true, normalised: stripped.toUpperCase() };
}

/** A plate as stored: the identity key plus what the user originally typed, for display. */
export interface Plate {
  normalised: string;
  display: string;
}

export type PlateResult = { ok: true; plate: Plate } | { ok: false; reason: PlateInvalidReason };

export function toPlate(raw: string): PlateResult {
  const v = validatePlate(raw);
  if (!v.ok) return v;
  return {
    ok: true,
    plate: { normalised: v.normalised, display: raw.trim().replace(/\s+/g, " ") },
  };
}

export function platesEqual(a: string, b: string): boolean {
  return normalisePlate(a) === normalisePlate(b);
}
