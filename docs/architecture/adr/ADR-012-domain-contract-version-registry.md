# ADR-012: Domain contract version registry and gate

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-A (Contract Infrastructure & Runtime Foundation)
- **Related:** [ADR-004](./ADR-004-versioned-contracts.md), [ADR-009](./ADR-009-provider-runtime-contract-baseline.md), [ADR-010](./ADR-010-agent-runtime-contract-baseline.md), [ADR-011](./ADR-011-session-manager-contract-baseline.md)

## Context

`ContractRegistry` lists per-contract versions, but Wave 01 evaluated adapters only through the global
`CONTRACT_VERSION` (`1.0.0`): `ProviderRegistry.create` called
`assertContractCompatible(required = adapter.contractVersion, provided = CONTRACT_VERSION)`. That made
the adapter's version the "required" side, so an adapter built to the additive `provider@1.1.0` line was
rejected as `consumer-ahead` (Wave 01.1 defect D1) and domain minors could not be accepted while
`CONTRACT_VERSION` stayed `1.0.0`. Agent and session also need a symmetric gate without coupling
domains to each other or to the kernel's global version.

## Decision

1. **Two version axes.** Global `CONTRACT_VERSION` (`1.0.0`) remains the kernel/module/event-envelope
   version. Domain contract versions in `ContractRegistry` are the compatibility contract for their
   domain. Wave 02-A sets `ContractRegistry.provider`, `.agent` and `.session` to `1.1.0`
   (additive baselines) and leaves `core`, `events`, `config`, `module`, `workspace` at `1.0.0`.
   `DefaultCompatibilityMatrix` gains `1.1.0` entries with status `supported` for the three domains and
   keeps the `1.0.0` entries `supported`. Package, CLI and `NEXUS_VERSION` versions are unchanged.
2. **Domain compatibility gate** in `@nexus/contracts` (`contract.ts`):
   - `DomainContractName = "provider" | "agent" | "session"`.
   - `evaluateDomainCompatibility(domain, providedVersion)` returns
     `{ compatible, reason, providedVersion, hostVersion, minSupportedVersion }` with reasons
     `ok | invalid-version | provider-behind | major-mismatch | consumer-ahead | unsupported`, where
     `hostVersion = ContractRegistry[domain]` and `minSupportedVersion` is the lowest non-removed matrix
     version for the domain. Precedence: invalid-version, provider-behind, major-mismatch,
     consumer-ahead, unsupported, ok.
   - `assertDomainContractCompatible(domain, providedVersion)` throws `ContractError` (`NEXUS_CONTRACT`)
     naming domain, provided, host and reason with `details: { domain, ...result }`.
   - `DomainContractRegistry` holds domain matrix entries, seeded from `ContractRegistry` +
     `DefaultCompatibilityMatrix`; `register(domain, version, { status?, since?, notes? })` rejects
     duplicate `domain@version`, invalid domain, version or status with `ContractError`;
     `list`/`find`/`resolve`/`evaluate`/`clone` are provided. The default registry used by the
     evaluators is private; tests mutate a fresh instance or `clone()`.
   - Existing `evaluateCompatibility` / `assertContractCompatible` behavior and messages are unchanged.
3. **Provider gate migration.** `ProviderRegistry.create` calls
   `assertDomainContractCompatible("provider", adapter.descriptor.contractVersion)` instead of
   `assertContractCompatible(..., CONTRACT_VERSION)`. ID/capability validation, dispose-on-reject,
   events and error wrapping are unchanged. `1.0.0` and `1.1.0` adapters are accepted; `2.0.0` is
   `major-mismatch`; `1.2.0` is `consumer-ahead`; `0.9.0` is `provider-behind`; unlisted `1.x` is
   `unsupported`; malformed versions are `invalid-version`.
4. **Tests and docs.** `tests/wave-01.1-contracts.test.ts` updates the provider-gate expectations (D1
   resolution) and registry versions; new `packages/contracts/test/domain-contracts.test.ts` and
   `packages/core/test/provider-version-gate.test.ts` cover the gate; `docs/architecture/contract-versioning.md`
   documents the axes, rules and evolution checklist.

## Consequences

- Additive domain minors no longer require bumping `CONTRACT_VERSION` or rejecting adapters built to
  them; a domain major mismatch still fails fast at the creation boundary with a typed error.
- Future `AgentRegistry` / session store gates reuse the same API and reason vocabulary.
- Domain versions remain independent; changing `agent` or `session` entries does not affect the
  `provider` gate.
- No new package, module, runtime dependency or error code is introduced; `errors.ts` subclasses are
  unchanged. Adding a new domain or matrix version is a documented checklist
  (`docs/architecture/contract-versioning.md` §6).
