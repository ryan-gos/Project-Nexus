import { ContractError } from "./errors.js";
import { compareSemVer, isSemVer, parseSemVer, type SemVer } from "./version.js";

export interface ContractDescriptor {
  name: string;
  version: SemVer;
  deprecatedSince?: SemVer;
  sunsetDate?: string;
}

export function defineContract(
  name: string,
  version: SemVer,
  options: { deprecatedSince?: SemVer; sunsetDate?: string } = {},
): ContractDescriptor {
  if (name.trim().length === 0) {
    throw new ContractError("Contract name must not be empty");
  }
  if (!isSemVer(version)) {
    throw new ContractError(`Invalid contract version: "${version}"`);
  }
  return { name, version, ...options };
}

/** Registry of contract versions shipped by this build. */
export const ContractRegistry = {
  core: "1.0.0",
  events: "1.0.0",
  config: "1.0.0",
  module: "1.0.0",
  provider: "1.0.0",
  agent: "1.0.0",
  session: "1.0.0",
  workspace: "1.0.0",
} as const satisfies Record<string, SemVer>;

export type ContractName = keyof typeof ContractRegistry;

export type CompatibilityReason = "ok" | "invalid-version" | "major-mismatch" | "consumer-ahead";

export interface CompatibilityResult {
  compatible: boolean;
  reason: CompatibilityReason;
  requiredVersion: string;
  providedVersion: string;
}

export function evaluateCompatibility(requiredVersion: string, providedVersion: string): CompatibilityResult {
  if (!isSemVer(requiredVersion) || !isSemVer(providedVersion)) {
    return { compatible: false, reason: "invalid-version", requiredVersion, providedVersion };
  }
  const required = parseSemVer(requiredVersion);
  const provided = parseSemVer(providedVersion);
  if (required.major !== provided.major) {
    return { compatible: false, reason: "major-mismatch", requiredVersion, providedVersion };
  }
  if (compareSemVer(providedVersion, requiredVersion) < 0) {
    return { compatible: false, reason: "consumer-ahead", requiredVersion, providedVersion };
  }
  return { compatible: true, reason: "ok", requiredVersion, providedVersion };
}

export function assertContractCompatible(
  contract: string,
  requiredVersion: string,
  providedVersion: string,
): void {
  const result = evaluateCompatibility(requiredVersion, providedVersion);
  if (!result.compatible) {
    throw new ContractError(
      `Contract "${contract}" is not compatible: required ${requiredVersion}, provided ${providedVersion} (${result.reason})`,
      { details: { contract, ...result } },
    );
  }
}

export type CompatibilityStatus = "supported" | "deprecated" | "removed";

export interface CompatibilityEntry {
  contract: string;
  version: string;
  status: CompatibilityStatus;
  since?: string;
  notes?: string;
}

export interface CompatibilityMatrix {
  readonly entries: readonly CompatibilityEntry[];
}

export function defineCompatibilityMatrix(entries: readonly CompatibilityEntry[]): CompatibilityMatrix {
  return { entries: [...entries] };
}

export function findCompatibility(
  matrix: CompatibilityMatrix,
  contract: string,
  version: string,
): CompatibilityEntry | undefined {
  return matrix.entries.find((entry) => entry.contract === contract && entry.version === version);
}

export function isSupportedVersion(matrix: CompatibilityMatrix, contract: string, version: string): boolean {
  const entry = findCompatibility(matrix, contract, version);
  return entry !== undefined && entry.status !== "removed";
}

/** Default matrix for Wave 01 contracts. */
export const DefaultCompatibilityMatrix: CompatibilityMatrix = defineCompatibilityMatrix([
  { contract: "core", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "events", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "config", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "module", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "provider", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "agent", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "session", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "workspace", version: "1.0.0", status: "supported", since: "0.1.0" },
]);
