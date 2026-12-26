# Contract Versioning — Global vs Domain Contracts

**Status:** Wave 02-A (Contract Infrastructure & Runtime Foundation)
**Owner:** A1 — Contract Registry Engineer
**Source of truth:** `packages/contracts/src/contract.ts`, `packages/contracts/src/version.ts`
**Related:** [ADR-004](./adr/ADR-004-versioned-contracts.md), [ADR-012](./adr/ADR-012-domain-contract-version-registry.md), [contracts.md](./contracts.md), [forward-compatibility.md](./forward-compatibility.md)

Nexus ships two version axes. They are related but never interchangeable.

## 1. Two version axes

| Axis | Value(s) | Carrier | Governs | Consumer |
| --- | --- | --- | --- | --- |
| Global contract version | `CONTRACT_VERSION = "1.0.0"` | `version.ts` (also `ContractRegistry.core`) | Module registration (`NexusKernel.register`), event envelope `NexusEvent.contractVersion`, kernel health and CLI reporting | Kernel, event bus, CLI |
| Domain contract versions | `provider`, `agent`, `session` = `"1.1.0"`; `core`, `events`, `config`, `module`, `workspace` = `"1.0.0"` | `ContractRegistry.<name>` | Public contract shapes of one domain (`packages/contracts/src/<domain>.ts`) and adapters/stores built against them | Owning domain registry (today `ProviderRegistry`) |

- `ContractRegistry` is the list of versions shipped by this build. `DefaultCompatibilityMatrix` records
  which of those versions the build knows, with status `supported | deprecated | removed`.
- Domain versions are **not** bumped for a single domain change by touching `CONTRACT_VERSION`. The global
  version stays `1.0.0` while `provider`, `agent` and `session` moved additively to `1.1.0`; package
  and CLI versions are not changed either.
- An adapter's `contractVersion` is always a **domain** contract version
  (`ProviderDescriptor.contractVersion` for providers; future agent/session descriptors likewise). It is
  never compared with `CONTRACT_VERSION`.

## 2. D1 resolution (Wave 01.1 → Wave 02-A)

Wave 01.1 recorded defect D1: `ProviderRegistry.create` compared the adapter's `contractVersion` with the
global `CONTRACT_VERSION` via `assertContractCompatible`, so a `1.1.0` adapter was rejected as
`consumer-ahead` even though ADR-009 planned an additive `provider@1.1.0`. Wave 02-A resolves D1:

- `ProviderRegistry.create` now calls `assertDomainContractCompatible("provider", adapter.descriptor.contractVersion)`.
- The gate evaluates against `ContractRegistry.provider` (`1.1.0`) and the domain's lowest non-removed
  matrix version (`1.0.0`), so adapters built to `1.0.0` and `1.1.0` are accepted.
- `tests/wave-01.1-contracts.test.ts` provider-gate expectations were updated in the same change; the
  legacy `evaluateCompatibility` / `assertContractCompatible` semantics and messages are unchanged.

## 3. Compatibility rules

`evaluateDomainCompatibility(domain, providedVersion)` returns
`{ compatible, reason, providedVersion, hostVersion, minSupportedVersion }` where:

- `hostVersion` = `ContractRegistry[domain]` (latest version this build ships for the domain).
- `minSupportedVersion` = lowest matrix entry for the domain whose status is not `removed`
  (`undefined` when the domain has no non-removed entry in the registry).

Precedence (first match wins):

| # | Reason | Condition | Compatible | Meaning / action |
| --- | --- | --- | --- | --- |
| 1 | `invalid-version` | Missing, empty, non-string or non-SemVer provided version | No | Producer declares a malformed `contractVersion`; fix the adapter/descriptor |
| 2 | `provider-behind` | `providedVersion < minSupportedVersion` | No | Provided contract is older than anything this build still supports (e.g. `0.9.0`); upgrade the adapter |
| 3 | `major-mismatch` | Provided major differs from `hostVersion` major | No | Breaking line change (e.g. `2.0.0`); requires a compatible major build |
| 4 | `consumer-ahead` | Same major and `providedVersion > hostVersion` | No | Provided contract is newer than this host knows (e.g. `1.2.0`); upgrade the host or pin the adapter |
| 5 | `unsupported` | No matrix entry for `domain@providedVersion`, or entry status is `removed` | No | Version was never shipped or was withdrawn; pick a supported version |
| 6 | `ok` | Matrix entry exists and status is `supported` or `deprecated` | Yes | Proceed |

Notes:

- `deprecated` entries remain compatible during the overlap window; only `removed` is rejected.
- The lowest non-removed version sets the floor even if it is `deprecated`; removal raises the floor.
- `evaluateCompatibility(requiredVersion, providedVersion)` and `assertContractCompatible` keep their
  original, narrower rule (same major, provided >= required; reasons `ok | invalid-version |
  major-mismatch | consumer-ahead`). Use them only for required-vs-provided pairs such as module
  registration against `CONTRACT_VERSION`.

### Diagnostics

`assertDomainContractCompatible(domain, providedVersion)` throws `ContractError` (`NEXUS_CONTRACT`) with:

- message: `Domain contract "<domain>" is not compatible: provided <provided>, host <host>, min supported <min|none> (<reason>)`
- details: `{ domain, compatible, reason, providedVersion, hostVersion, minSupportedVersion }`

`ProviderRegistry.create` lets this error propagate after disposing the rejected adapter, so no created
event is emitted and no adapter resources leak.

## 4. API (from `@nexus/contracts`)

```ts
export type DomainContractName = "provider" | "agent" | "session";
export const DOMAIN_CONTRACT_NAMES: readonly DomainContractName[];
export type DomainCompatibilityReason =
  | "ok"
  | "invalid-version"
  | "provider-behind"
  | "major-mismatch"
  | "consumer-ahead"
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

export function evaluateDomainCompatibility(
  domain: DomainContractName,
  providedVersion: string,
): DomainCompatibilityResult;
export function assertDomainContractCompatible(domain: DomainContractName, providedVersion: string): void;

export class DomainContractRegistry {
  constructor(entries?: readonly CompatibilityEntry[]); // defaults to domain entries of DefaultCompatibilityMatrix
  clone(): DomainContractRegistry;
  register(domain: DomainContractName, version: string, options?: DomainVersionRegistration): CompatibilityEntry;
  list(domain?: DomainContractName): CompatibilityEntry[];
  find(domain: DomainContractName, version: string): CompatibilityEntry | undefined;
  resolve(domain: DomainContractName): DomainContractResolution;
  evaluate(domain: DomainContractName, providedVersion: string): DomainCompatibilityResult;
}
```

- `new DomainContractRegistry()` seeds a fresh instance from `ContractRegistry` + `DefaultCompatibilityMatrix`;
  `clone()` copies an instance. The shared registry used by `evaluateDomainCompatibility` is private, so
  registering a version in a fresh/cloned instance never mutates default state.
- `register` rejects duplicate `domain@version`, invalid domain, invalid version and invalid status with
  `ContractError`.
- Each domain is evaluated independently: a change to `agent` or `session` entries never affects the
  `provider` gate, and vice versa.

## 5. Producer and consumer rules

**Producers (adapters, stores, extensions)**

- Declare the **domain** contract version you implement (e.g. `ProviderDescriptor.contractVersion = "1.0.0"`
  or `"1.1.0"`). Implement optional additions only after targeting a minor that includes them.
- Never send `CONTRACT_VERSION` as if it were a domain version.
- Use a SemVer `MAJOR.MINOR.PATCH` string; omit nothing.

**Consumers (core registries, runtime modules)**

- Gate a domain adapter with `assertDomainContractCompatible(domain, declaredVersion)` at the creation
  boundary, before emitting created events or exposing the adapter. Dispose the adapter on rejection.
- Feature-detect optional members; do not reject a lower supported minor because an optional capability is
  missing.
- Keep the gate on the domain the adapter belongs to; do not compare across domains.

## 6. Adding or deprecating a domain version

To add an additive minor for a domain (no new package/module, no package version bump):

1. Update the domain contract types additively (optional fields/methods, new types) and record an ADR if a
   contract baseline changes.
2. Set `ContractRegistry.<domain>` to the new version and add a `DefaultCompatibilityMatrix` entry
   `{ contract, version, status: "supported", since, notes }`. Keep older supported entries.
3. Update `docs/architecture/contracts.md` (§1, §2, §9) and `docs/architecture/forward-compatibility.md` (§4).
4. Keep the owning registry gate on `assertDomainContractCompatible`; add/adjust tests in
   `packages/contracts/test/domain-contracts.test.ts` and the owning package's gate test.
5. Run `npm run verify`. Do not change `CONTRACT_VERSION`, `NEXUS_VERSION` or package versions unless the
   global kernel/module/event surface changed.

To add a new domain: extend `DomainContractName` and `DOMAIN_CONTRACT_NAMES`, register its versions in
`ContractRegistry` and `DefaultCompatibilityMatrix`, add the gate call in the owning registry, and add
tests.

To deprecate a domain version: register/mark the matrix entry `status: "deprecated"` with `since` and
`notes` (still accepted). Remove it only in the next major line by setting `status: "removed"` (rejected
as `unsupported`), per the deprecation policy in `forward-compatibility.md` §7.
