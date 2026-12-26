export const NEXUS_VERSION = "0.1.0";
export const CONTRACT_VERSION = "1.0.0";

export type SemVer = `${number}.${number}.${number}`;

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
}

export function isSemVer(value: string): value is SemVer {
  return SEMVER_PATTERN.test(value);
}

export function parseSemVer(value: string): ParsedSemVer {
  const match = SEMVER_PATTERN.exec(value);
  if (match === null) {
    throw new RangeError(`Invalid semantic version: "${value}"`);
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareSemVer(a: string, b: string): -1 | 0 | 1 {
  const left = parseSemVer(a);
  const right = parseSemVer(b);
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] < right[key]) return -1;
    if (left[key] > right[key]) return 1;
  }
  return 0;
}

/**
 * Compatibility rule (see docs/architecture/forward-compatibility.md):
 * - major versions must match;
 * - the provided version must be greater than or equal to the required version.
 */
export function isVersionCompatible(required: string, provided: string): boolean {
  const requiredVersion = parseSemVer(required);
  const providedVersion = parseSemVer(provided);
  if (requiredVersion.major !== providedVersion.major) return false;
  return compareSemVer(provided, required) >= 0;
}
