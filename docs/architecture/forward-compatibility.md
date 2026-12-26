# Forward Compatibility

**Status:** Wave 01 baseline (v0.1)
**Owner:** Architect

This document defines how Nexus tolerates growth without breaking consumers: adapter boundaries, versioned contracts, capability detection, the compatibility matrix, migration strategy, contract tests and the deprecation policy.

| Mechanism | Section | Implementation |
| --- | --- | --- |
| Adapter Layer | §1 | `contracts/src/{provider,agent,session}.ts`, `infrastructure/src/{database,logger}.ts` |
| Versioned Contracts | §2 | `contracts/src/version.ts`, `contracts/src/contract.ts` |
| Capability Detection | §3 | `contracts/src/provider.ts`, `core/src/provider-registry.ts` (`CapabilitySet`) |
| Compatibility Matrix | §4 | `DefaultCompatibilityMatrix`, `findCompatibility`, `isSupportedVersion`, `DomainContractRegistry`, `evaluateDomainCompatibility`, `assertDomainContractCompatible` (`contracts/src/contract.ts`) |
| Migration Strategy | §5 | `infrastructure/src/migrations.ts`, `infrastructure/src/config-store.ts`, `core/src/workspace.ts` |
| Contract Tests | §6 | `packages/*/test`, `scripts/test.mjs`, `.github/workflows/ci.yml` |
| Deprecation Policy | §7 | `ContractDescriptor.deprecatedSince/sunsetDate`, `ProviderDeprecation` |

## 1. Adapter Layer

Volatile integrations never leak into core. Every one is represented by an interface in `@nexus/contracts` (or infrastructure) and implemented by a pluggable adapter.

| Volatility | Boundary | Wave 01 implementation | Future implementation |
| --- | --- | --- | --- |
| Model provider | `ProviderFactory` -> `ProviderAdapter` (`contracts/src/provider.ts`) | None (registry only) | Vendor packages register factories in `ProviderRegistry` |
| Agent runtime | `AgentFactory` -> `AgentAdapter` (`contracts/src/agent.ts`) | None (contract only) | Agent packages |
| Session persistence | `SessionStore` (`contracts/src/session.ts`) | None (contract only) | In-memory, SQLite, remote stores |
| Database driver | `Database` (`infrastructure/src/database.ts`) | `SqliteDatabase` (`node:sqlite`) | Other drivers behind the same interface |
| Log destination | `LogSink` (`infrastructure/src/logger.ts`) | console (JSON lines), memory | File/OTLP/HTTP exporters |
| Config source | `ConfigStore`, `parseEnvConfig` | versioned JSON file, `NEXUS_*` env | Secret managers, remote config |
| Runtime feature | `NexusModule` | registry + lifecycle | Feature modules |

Rules:

- Core code may only reference the contract interface, never a vendor type or SDK.
- Factories receive a `ProviderContext` / `AgentContext` / `ModuleContext`; they do not import the kernel.
- Adapters must validate their own configuration and throw `NexusError` subclasses (with `cause`) on failure.
- Each adapter declares its domain `contractVersion` (providers) so compatibility can be checked on creation against `ContractRegistry.<domain>`.

## 2. Versioned Contracts

- Every boundary-crossing artifact is versioned: provider descriptors, event envelopes, config files, workspace manifests, and the contract registry.
- Version format is SemVer; validation uses `isSemVer`. Two axes exist (see [contract-versioning.md](./contract-versioning.md) and ADR-012):
  - **Global `CONTRACT_VERSION`** (`1.0.0`) covers module registration, event envelopes, kernel health and CLI; runtime checks use `assertContractCompatible` / `evaluateCompatibility` (**same major, provided >= required**).
  - **Domain contract versions** (`ContractRegistry.provider/agent/session = 1.1.0`) cover one domain's public shapes; gates use `evaluateDomainCompatibility` / `assertDomainContractCompatible` with reasons `ok | invalid-version | provider-behind | major-mismatch | consumer-ahead | unsupported` against the host `ContractRegistry.<domain>` and the lowest non-removed matrix version. Additive domain minors do not bump `CONTRACT_VERSION`.
- Bump rules:
  - **Minor**: additive, optional fields; new event types; new error codes; new optional capabilities; looser validation. Consumers must tolerate unknown fields.
  - **Patch**: documentation, bug fixes, no schema change.
  - **Major**: any removal/rename/semantic change, new required fields, stricter validation, changed event payload meaning, removed events/capabilities.
- Consumers must ignore unknown event payload fields and unknown capabilities; producers must never reuse a removed field name with a different meaning.
- `NexusEvent.contractVersion` identifies the envelope/payload contract in force when the event was emitted. Handlers that require a minimum version should check it before consuming new fields.

## 3. Capability Detection

- Providers declare `capabilities: CapabilityDescriptor[]` (`id`, `version`, optional `optional`).
- `CapabilitySet` (`@nexus/core`) exposes `supports(id, minVersion?)` and `require(id, minVersion?)`. With no `minVersion`, `supports` is true when the capability exists in any version. With a `minVersion`, the declared version must be compatible with it (same major, declared >= required).
- Optional capabilities may be absent; core features must call `supports()` first or catch `ProviderError` from `require()`.
- Capability ids are stable dot-separated names; new ids are additive. Removing or re-meaning a capability is a major change.
- Capability descriptors are validated when an adapter is created (`ProviderRegistry.validateAdapter` -> `CapabilitySet`): non-empty id, valid SemVer, no duplicates.

## 4. Compatibility Matrix

`DefaultCompatibilityMatrix` (`packages/contracts/src/contract.ts`) records `{ contract, version, status, since?, notes? }` for each contract version this build knows, with status `supported | deprecated | removed`.

- `findCompatibility(matrix, contract, version)` and `isSupportedVersion(matrix, contract, version)` are the query helpers.
- `DomainContractRegistry` (seeded from `ContractRegistry` + `DefaultCompatibilityMatrix`) holds the `provider`/`agent`/`session` entries for the domain gate; `register(domain, version, { status?, since?, notes? })` rejects duplicates and invalid input with `ContractError`. Mutate a fresh instance or `clone()`; the shared default used by the evaluators is private.
- A version is supported while its entry is `supported` or `deprecated`; `removed` versions are unsupported. The minimum supported version of a domain is its lowest non-removed entry; provided versions below it fail `provider-behind`.
- Deprecation metadata (`deprecatedSince`, `sunsetDate`) lives on `ContractDescriptor` (`defineContract`) and `ProviderDeprecation` (`ProviderDescriptor.deprecated`); matrix entries carry `status: "deprecated"`, `since` and `notes`.
- Adding a supported version requires updating `ContractRegistry`, the matrix and `docs/architecture/contracts.md`.
- When a new major line ships, this build's matrix keeps the previous line as `deprecated` for the overlap window, then `removed` in the following major.

| Contract | 1.0.0 | 1.1.0 | Notes |
| --- | --- | --- | --- |
| core, events, config, module, workspace | supported | — | Wave 01 baseline |
| provider, agent, session | supported | supported | Wave 01 baseline + Wave 02-A additive domain minor |

## 5. Migration Strategy

| Artifact | Mechanism | Rules |
| --- | --- | --- |
| Database schema | `Migrator` + `defineMigration` (`packages/infrastructure/src/migrations.ts`) | Ids `000N_snake_case`, sorted lexicographically; checksum (SHA-256 of id, name, `up` source) recorded and verified on every run; each migration runs inside a transaction; `up()` is idempotent (applied ids skipped); forward-only in production, `down()` for development/rollback; baseline: `0001_baseline`. |
| Config file | `ConfigStore.fromFile/fromObject` with `ConfigMigration[]` | `schemaVersion` required; major mismatch -> `ConfigError` (manual migration); same-major chain `from -> to` applied in order with advancement checks; missing migration -> `ConfigError`. |
| Workspace manifest | `parseWorkspaceManifest` | Major version gate: major must equal 1; other majors rejected with `WorkspaceError`. Follow-up minor versions may be read by the same parser. |
| Protocol contracts | `assertDomainContractCompatible` (provider domain), `assertContractCompatible` (global) | Provider creation checks `ProviderDescriptor.contractVersion` via the provider domain gate (`ContractRegistry.provider`, `1.1.0`); module registration (`NexusKernel.register`) checks against `CONTRACT_VERSION` (`1.0.0`); failure -> `ContractError`. |
| Event payloads | `contractVersion` on envelope + `NexusEventMap` | Additive changes only within a major; handlers tolerate extra fields. |

General rules:

1. Migrations are append-only after being applied anywhere shared. Editing an applied migration is detected by checksum.
2. Never rewrite history with a new migration id; add a new id.
3. Data migrations must not depend on runtime modules or the network.
4. Every migration ships with a test covering apply, idempotency and failure rollback.

## 6. Contract Tests

- Contract tests live in each package's `test/` directory and import through the public package root.
- They assert: version parsing/compatibility results, error codes and serialization, event pattern matching, lifecycle transitions, emitted event order, config precedence/validation, migration apply/idempotency/rollback/checksum, workspace manifest gates, provider capability detection and contract-version rejection.
- Any contract change must update or add tests in the mapping table in `docs/architecture/contracts.md` section 9.
- `npm run verify` (format, lint, build, typecheck, tests) is the gate; CI runs it on every push/PR.

## 7. Deprecation Policy

| Phase | Action |
| --- | --- |
| Announce | Mark the contract version/entry `deprecated` in the compatibility matrix (`status: "deprecated"`, `since`, `notes`); set `deprecatedSince`/`sunsetDate` on the `ContractDescriptor`; update docs; surface `ProviderDescriptor.deprecated` where the runtime can observe usage. |
| Overlap | Keep the deprecated surface functional for at least one minor release and at least 30 days, whichever is longer; new code must use the replacement. |
| Remove | Only in the next major version: set matrix status `removed`, remove code, note in the changelog. |

- Providers may self-declare `deprecated: { since, sunsetDate?, message? }`.
- `defineContract(name, version, { deprecatedSince, sunsetDate })` records deprecation metadata for contract descriptors.
- Removing an event type, error code, config key or capability follows the same three phases.
- No deprecation may be skipped for a surface that external packages could have adopted (anything in `@nexus/contracts` or the documented service keys).
