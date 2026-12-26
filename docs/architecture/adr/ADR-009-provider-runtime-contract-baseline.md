# ADR-009: Provider runtime contract baseline

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 01.1 (Stabilization & Hardening)
- **Contract:** `provider` (1.0.0 baseline; additive 1.1.0 proposals for Wave 02)

## Context

Wave 01 defined only provider registration and capability detection
(`ProviderDescriptor`, `ProviderFactory`, `ProviderAdapter` with optional `healthCheck`/`dispose`,
`CapabilitySet`, `ProviderRegistry`). A provider cannot yet be asked to do work: there is no model
identity, no request/response abstraction, no streaming, no tool calls, no cancellation and no error
classification beyond `NEXUS_PROVIDER` + `retryable` (`packages/contracts/src/provider.ts`,
`packages/core/src/provider-registry.ts`). Wave 02 needs a stable provider contract baseline before
any vendor adapter or runtime module is built.

## Decision

1. **Adopt the Wave 01 provider contract as the baseline** and keep it unchanged: `ProviderDescriptor`,
   `CapabilityDescriptor`, `CapabilityRegistry`,
   `ProviderContext`, `ProviderAdapter`, `ProviderFactory`, `ProviderError`.
2. **Extend additively (minor bump `provider@1.1.0`) in Wave 01.2/Wave 02** with proposed shapes:
   - Model identity: `ModelId`, `ModelRef { providerId, modelId }`, `ModelDescriptor`, `ModelCapabilityDescriptor`, `listModels?`.
   - Invocation: `ProviderRequest`, `ProviderResponse`, `ProviderMessage`, `ProviderStreamChunk`,
     `ProviderToolCall`, `ProviderToolResult`, `ProviderInvokeOptions`; optional
     `ProviderAdapter.invoke?` / `stream?` / `listModels?`.
   - Cancellation: `ProviderInvokeOptions.signal` (`AbortSignal`) and `timeoutMs`, enforced by the runtime.
   - Error classification: keep one code `NEXUS_PROVIDER`; add `details.category`
     (`ProviderErrorCategory`) and `retryable` rather than new error codes.
3. **Export `PROVIDER_ID_PATTERN` from `@nexus/contracts`** (moved from core) so adapters and model
   refs share one rule.
4. **Reserve `nexus.provider.*`** for runtime invocation events (request started/completed/failed),
   emitted by a provider runtime module, distinct from `nexus.core.provider.*` registry events.
5. **Direction constraint:** the provider contract depends only on shared primitives (`config`,
   `events`, `logger`, `version`, `errors`, shared capability/usage) and never on `agent` or
   `session`.

## Consequences

- All proposed additions are optional fields/methods and new types, so Wave 01 adapters and consumers
  keep compiling; `ContractRegistry.provider` and `DefaultCompatibilityMatrix` are updated to
  `1.1.0` in the implementing change, and the global `CONTRACT_VERSION` is not bumped for this
  domain-additive change.
- Making any proposed optional method required later is a major change (deprecation overlap applies).
- Vendor packages implement `ProviderAdapter`/`ProviderFactory` and register through
  `ProviderRegistry`; core never imports a vendor SDK.
- A provider runtime module (`NexusModule`) owns timeout/cancellation enforcement, model resolution
  and `nexus.provider.*` events; it must not call into agents.
- Review detail and gap evidence: `docs/architecture/reviews/provider-contract-review.md`.
