import { describe, expect, it } from "vitest";
import { resolveVersion } from "./versioning";

const v = (version: number, effectiveFrom: number) => ({ version, effectiveFrom });

describe("resolveVersion", () => {
  const versions = [v(2, 200), v(1, 100), v(3, 300)];

  it.each([
    [50, undefined], // nothing in force yet
    [100, 1], // effective exactly at its start
    [199, 1],
    [200, 2],
    [299, 2],
    [300, 3],
    [10_000, 3],
  ])("at %d -> version %s", (at, expected) => {
    expect(resolveVersion(versions, at)?.version).toBe(expected);
  });

  it("returns undefined for an empty list", () => {
    expect(resolveVersion([], 1)).toBeUndefined();
  });

  it("breaks effectiveFrom ties with the higher version", () => {
    expect(resolveVersion([v(1, 100), v(2, 100)], 100)?.version).toBe(2);
  });

  it("does not depend on input order", () => {
    expect(resolveVersion([...versions].reverse(), 250)?.version).toBe(2);
  });
});
