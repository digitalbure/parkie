/**
 * Versioned business rules (CLAUDE.md): rate tables, policies and plans are versioned; sessions and
 * notices store the version applied. A new version takes effect at `effectiveFrom` and never
 * changes anything already paid.
 */

export interface Versioned {
  /** Monotonic per rule set (rate table / policy). */
  version: number;
  /** UTC epoch ms from which this version applies. */
  effectiveFrom: number;
}

/**
 * The version in force at `at`: the one with the latest `effectiveFrom` <= `at`
 * (ties broken by the higher `version`). Undefined if none is in force yet.
 */
export function resolveVersion<T extends Versioned>(
  versions: readonly T[],
  at: number,
): T | undefined {
  let best: T | undefined;
  for (const v of versions) {
    if (v.effectiveFrom > at) continue;
    if (
      best === undefined ||
      v.effectiveFrom > best.effectiveFrom ||
      (v.effectiveFrom === best.effectiveFrom && v.version > best.version)
    ) {
      best = v;
    }
  }
  return best;
}
