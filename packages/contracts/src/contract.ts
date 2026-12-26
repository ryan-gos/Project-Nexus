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
  provider: "1.1.0",
  agent: "1.1.0",
  session: "1.1.0",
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

/** Default matrix for Wave 01 baseline contracts and Wave 02 domain versions. */
export const DefaultCompatibilityMatrix: CompatibilityMatrix = defineCompatibilityMatrix([
  { contract: "core", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "events", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "config", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "module", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "provider", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "provider", version: "1.1.0", status: "supported", since: "0.1.0" },
  { contract: "agent", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "agent", version: "1.1.0", status: "supported", since: "0.1.0" },
  { contract: "session", version: "1.0.0", status: "supported", since: "0.1.0" },
  { contract: "session", version: "1.1.0", status: "supported", since: "0.1.0" },
  { contract: "workspace", version: "1.0.0", status: "supported", since: "0.1.0" },
]);

export type DomainContractName = "provider" | "agent" | "session";

/** Runtime list of domain contract names (same order as the DomainContractName union). */
export const DOMAIN_CONTRACT_NAMES: readonly DomainContractName[] = ["provider", "agent", "session"];

export type DomainCompatibilityReason =
  | "ok"
  | "invalid-version"
  | "major-mismatch"
  | "consumer-ahead"
  | "provider-behind"
  | "unsupported";

export interface DomainCompatibilityResult {
  compatible: boolean;
  reason: DomainCompatibilityReason;
  providedVersion: string;
  hostVersion: string;
  minSupportedVersion: string | undefined;
}

export interface DomainVersionRegistration {
  status?: CompatibilityStatus;
  since?: string;
  notes?: string;
}

export interface DomainContractResolution {
  domain: DomainContractName;
  hostVersion: string;
  minSupportedVersion: string | undefined;
  entries: readonly CompatibilityEntry[];
}

const COMPATIBILITY_STATUSES: readonly CompatibilityStatus[] = ["supported", "deprecated", "removed"];

function isDomainContractName(value: unknown): value is DomainContractName {
  return typeof value === "string" && (DOMAIN_CONTRACT_NAMES as readonly string[]).includes(value);
}

function requireDomainContractName(domain: unknown): DomainContractName {
  if (!isDomainContractName(domain)) {
    throw new ContractError(`Invalid domain contract name: "${String(domain)}"`, {
      details: { domain, allowed: [...DOMAIN_CONTRACT_NAMES] },
    });
  }
  return domain;
}

function isValidVersionString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && isSemVer(value);
}

function providedVersionLabel(providedVersion: unknown): string {
  if (typeof providedVersion === "string") return providedVersion;
  if (providedVersion === undefined || providedVersion === null) return "<missing>";
  return String(providedVersion);
}

function lowestNonRemovedVersion(entries: readonly CompatibilityEntry[]): string | undefined {
  let lowest: string | undefined;
  for (const entry of entries) {
    if (entry.status === "removed") continue;
    if (!isSemVer(entry.version)) continue;
    if (lowest === undefined || compareSemVer(entry.version, lowest) < 0) lowest = entry.version;
  }
  return lowest;
}

/**
 * Registry of domain contract versions (provider, agent, session) that this build knows.
 * A fresh instance is seeded from ContractRegistry + DefaultCompatibilityMatrix; use clone()
 * to experiment without touching shared state.
 */
export class DomainContractRegistry {
  private readonly entries: CompatibilityEntry[];

  constructor(entries: readonly CompatibilityEntry[] = DefaultCompatibilityMatrix.entries) {
    this.entries = [];
    for (const entry of entries) {
      if (!isDomainContractName(entry.contract)) continue;
      const options: DomainVersionRegistration = { status: entry.status };
      if (entry.since !== undefined) options.since = entry.since;
      if (entry.notes !== undefined) options.notes = entry.notes;
      this.add(entry.contract, entry.version, options);
    }
  }

  /** Copies this registry; the clone can be mutated (registered) without affecting this instance. */
  clone(): DomainContractRegistry {
    return new DomainContractRegistry(this.entries.map((entry) => ({ ...entry })));
  }

  register(
    domain: DomainContractName,
    version: string,
    options: DomainVersionRegistration = {},
  ): CompatibilityEntry {
    const name = requireDomainContractName(domain);
    return this.add(name, version, options);
  }

  list(domain?: DomainContractName): CompatibilityEntry[] {
    const name = domain === undefined ? undefined : requireDomainContractName(domain);
    return this.entries
      .filter((entry) => name === undefined || entry.contract === name)
      .map((entry) => ({ ...entry }));
  }

  find(domain: DomainContractName, version: string): CompatibilityEntry | undefined {
    const name = requireDomainContractName(domain);
    const entry = this.entries.find((candidate) => candidate.contract === name && candidate.version === version);
    return entry === undefined ? undefined : { ...entry };
  }

  resolve(domain: DomainContractName): DomainContractResolution {
    const name = requireDomainContractName(domain);
    const domainEntries = this.entries.filter((entry) => entry.contract === name);
    return {
      domain: name,
      hostVersion: ContractRegistry[name],
      minSupportedVersion: lowestNonRemovedVersion(domainEntries),
      entries: domainEntries.map((entry) => ({ ...entry })),
    };
  }

  evaluate(domain: DomainContractName, providedVersion: string): DomainCompatibilityResult {
    const name = requireDomainContractName(domain);
    const resolution = this.resolve(name);
    const hostVersion = resolution.hostVersion;
    const minSupportedVersion = resolution.minSupportedVersion;
    if (!isValidVersionString(providedVersion)) {
      return {
        compatible: false,
        reason: "invalid-version",
        providedVersion: providedVersionLabel(providedVersion),
        hostVersion,
        minSupportedVersion,
      };
    }
    if (minSupportedVersion !== undefined && compareSemVer(providedVersion, minSupportedVersion) < 0) {
      return { compatible: false, reason: "provider-behind", providedVersion, hostVersion, minSupportedVersion };
    }
    if (parseSemVer(providedVersion).major !== parseSemVer(hostVersion).major) {
      return { compatible: false, reason: "major-mismatch", providedVersion, hostVersion, minSupportedVersion };
    }
    if (compareSemVer(providedVersion, hostVersion) > 0) {
      return { compatible: false, reason: "consumer-ahead", providedVersion, hostVersion, minSupportedVersion };
    }
    const entry = this.entries.find((candidate) => candidate.contract === name && candidate.version === providedVersion);
    if (entry === undefined || entry.status === "removed") {
      return { compatible: false, reason: "unsupported", providedVersion, hostVersion, minSupportedVersion };
    }
    return { compatible: true, reason: "ok", providedVersion, hostVersion, minSupportedVersion };
  }

  private add(
    domain: DomainContractName,
    version: string,
    options: DomainVersionRegistration,
  ): CompatibilityEntry {
    if (!isValidVersionString(version)) {
      throw new ContractError(`Invalid contract version "${String(version)}" for domain "${domain}"`, {
        details: { domain, version, reason: "invalid-version" },
      });
    }
    const status = options.status ?? "supported";
    if (!COMPATIBILITY_STATUSES.includes(status)) {
      throw new ContractError(`Invalid compatibility status "${String(status)}" for "${domain}@${version}"`, {
        details: { domain, version, status },
      });
    }
    if (this.entries.some((entry) => entry.contract === domain && entry.version === version)) {
      throw new ContractError(`Domain contract "${domain}@${version}" is already registered`, {
        details: { domain, version },
      });
    }
    const entry: CompatibilityEntry = { contract: domain, version, status };
    if (options.since !== undefined) entry.since = options.since;
    if (options.notes !== undefined) entry.notes = options.notes;
    this.entries.push(entry);
    return { ...entry };
  }
}

const defaultDomainContractRegistry = new DomainContractRegistry();

/**
 * Evaluates a provided domain contract version against the host build:
 * invalid-version -> provider-behind -> major-mismatch -> consumer-ahead -> unsupported -> ok.
 */
export function evaluateDomainCompatibility(
  domain: DomainContractName,
  providedVersion: string,
): DomainCompatibilityResult {
  return defaultDomainContractRegistry.evaluate(domain, providedVersion);
}

export function assertDomainContractCompatible(domain: DomainContractName, providedVersion: string): void {
  const result = evaluateDomainCompatibility(domain, providedVersion);
  if (!result.compatible) {
    const minSupported = result.minSupportedVersion ?? "none";
    throw new ContractError(
      `Domain contract "${domain}" is not compatible: provided ${result.providedVersion}, host ${result.hostVersion}, min supported ${minSupported} (${result.reason})`,
      { details: { domain, ...result } },
    );
  }
}
