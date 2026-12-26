# ADR-004: Versioned contracts and forward compatibility

- **Status:** Accepted
- **Date:** 2026-12-26
- **Overview IDs:** D4

## Context

Providers, events, configuration files and workspace manifests outlive a single build; consumers
must be able to detect and reject incompatibility deterministically.

## Decision

- SemVer everywhere (`packages/contracts/src/version.ts`): `isSemVer`, `parseSemVer`,
  `compareSemVer`; compatibility = same major and provided >= required (`isVersionCompatible`,
  `evaluateCompatibility`), asserted via `assertContractCompatible` (`ContractError`).
- `CONTRACT_VERSION = "1.0.0"`; `ContractRegistry` lists the shipped versions of `core`, `events`,
  `config`, `module`, `provider`, `agent`, `session`, `workspace`;
  `DefaultCompatibilityMatrix` records status `supported | deprecated | removed` with
  `findCompatibility` / `isSupportedVersion`.
- Versioned runtime boundaries: `ProviderDescriptor.contractVersion` checked at creation
  (`ProviderRegistry.create`), `ModuleDescriptor.contractVersion` checked at registration
  (`NexusKernel.register`), `NexusEvent.contractVersion` stamped by `EventBus.emit`, config
  `schemaVersion` (`CONFIG_SCHEMA_VERSION = "1.0.0"`), workspace `schemaVersion = "1.0.0"`.
- Additive changes are minor; removals/renames/semantic changes/stricter validation are major.

## Consequences

- Consumers ignore unknown fields/capabilities; producers never reuse removed field names.
- Any contract change updates `contracts.md`, `forward-compatibility.md`, the matrix and contract
  tests in one change.
- Major mismatch fails fast at the boundary with a typed error.
