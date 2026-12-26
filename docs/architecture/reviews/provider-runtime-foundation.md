# Provider Runtime Foundation — Implementation Notes (Wave 02-A, A2)

**Status:** Implemented
**Scope:** Additive provider contract shapes (`provider@1.1.0`) + minimal runtime skeleton
**Related:** [ADR-013](../adr/ADR-013-provider-runtime-contract-foundation.md), [provider-contract-review.md](./provider-contract-review.md), [dependency-graph.md](./dependency-graph.md)

## What landed

| Area | Location |
| --- | --- |
| Model identity, metadata, messages, tools, request/response, stream events, options, error categories | `packages/contracts/src/provider.ts` |
| Optional `invoke` / `stream` / `listModels` on `ProviderAdapter` | `packages/contracts/src/provider.ts` |
| `validateProviderRequest`, `invokeProvider`, `collectProviderStream` | `packages/core/src/provider-runtime.ts` (exported via `@nexus/core`) |
| Contract shape/import tests | `packages/contracts/test/provider-contracts.test.ts` |
| Runtime behavior tests (fake adapters) | `packages/core/test/provider-runtime.test.ts` |

## Behavior notes

- **Validation:** `validateProviderRequest` throws `ProviderError` (`NEXUS_PROVIDER`) with
  `details.category = "invalid-request"` and `details.issues = [{ path, message }...]`. Checked:
  `model` object, non-empty `providerId`/`modelId`, optional non-empty `variant`, non-empty
  `messages` array, role in `system|user|assistant|tool`, string or non-empty part array content
  (parts: `text` needs non-empty `text`; `image` needs non-empty `url`; `file` needs non-empty
  `uri`), non-empty tool names, and object-typed `tools`/`params`/`metadata`.
- **Timeout/cancellation:** `invokeProvider` and `collectProviderStream` race the adapter
  operation against a guard. The guard aborts an internal `AbortSignal` (passed to the adapter) and
  rejects independently, so an adapter that ignores the signal still cannot hang the call. Timers
  are cleared and abort listeners removed in `finally`; stream cleanup calls iterator `return()`
  without awaiting it so a stuck iterator cannot block cancellation.
- **Error mapping:** `timeout` (retryable `true`), `cancelled` (retryable `false`),
  `provider-failed` with `cause` preserved for unknown failures and unclassified
  `ProviderError` (classified `ProviderError` instances pass through unchanged).
- **Missing optional methods:** `invokeProvider` without `adapter.invoke` or
  `collectProviderStream` without `adapter.stream` throws `ProviderError` with category
  `invalid-request` and a message naming the missing method (there is no `unsupported` category in
  the approved union).
- **Stream events:** the runtime yields adapter events unchanged except terminal `error` events,
  which are converted to `ProviderError` rejections using `error.category` (default
  `provider-failed`) and `error.retryable` (default derived from category).
- **Dependency direction:** `provider.ts` imports only `./config.js`, `./events.js`,
  `./logger.js`, `./version.js`; the runtime imports only `@nexus/contracts`.
  `Provider` never imports `Agent`/`Session`. Asserted by source-text tests in
  `provider-contracts.test.ts`.

## Not in this change

- `ContractRegistry.provider`/`DefaultCompatibilityMatrix` bump to `1.1.0` and the provider gate
  change (A1). Runtime tests use `CONTRACT_VERSION` (`1.0.0`) adapters and the existing
  `ProviderRegistry` behavior.
- `PROVIDER_ID_PATTERN` export, `nexus.provider.*` events, model routing, metrics and vendor
  adapters.
- `TokenUsage` relocation/alias in `agent.ts` (provider uses its own `ProviderTokenUsage`).

## Wave 02-B implementation

Wave 02-B adds the `ProviderRuntime` service in `packages/core/src/provider-runtime.ts`
(additive, exported from `@nexus/core`; see [ADR-016](../adr/ADR-016-provider-runtime-service.md)).

| Area | Location |
| --- | --- |
| `ProviderRuntime`, `ProviderRuntimeOptions`, `ProviderRuntimeRegistry` | `packages/core/src/provider-runtime.ts` |
| `createProviderRuntimeModule`, `PROVIDER_RUNTIME_MODULE_ID`, `PROVIDER_RUNTIME_SERVICE_KEY` | `packages/core/src/provider-runtime.ts` |
| Service tests (catalog, lifecycle, dispatch, hooks, module wrapper) | `packages/core/test/provider-runtime-service.test.ts` |

- **Model catalog:** `refreshModels(providerId?)` calls `listModels()` on created adapters, skips
  invalid entries (non-object, mismatched/empty `providerId`, empty `modelId`), dedupes by
  `providerId + modelId` (first wins) and caches per provider; `listModels`/`modelsForProvider`
  return copies; `resolveModel` returns `undefined` when unknown and `requireModel` throws
  `ProviderError` category `invalid-request`.
- **Adapter lifecycle:** `createAdapter(providerId, config?)` uses `registry.create` (registry
  validation and contract gate unchanged), re-creation disposes the previous adapter, and
  `disposeAdapter`/`disposeAll` call `dispose()` and wrap/aggregate failures as
  `ProviderError` category `provider-failed` with `cause`.
- **Dispatch rules:** an adapter must be created first (no auto-create); if the adapter declares
  capabilities it must declare `chat.completion`; once a provider catalog is non-empty, unlisted
  models are rejected with `invalid-request`. Dispatch delegates to `invokeProvider` /
  `collectProviderStream`, so timeout/cancel/provider-failed mapping is unchanged.
- **Observability:** optional `metrics.observe("nexus.provider.invoke.duration" | "nexus.provider.stream.duration", ms, { providerId, modelId, outcome })`,
  `diagnostics.record(...)` on dispatch/listModels/dispose failures, and `logger` info/warn.
- **Boundaries:** `provider-runtime.ts` still imports only `@nexus/contracts` (plus
  `node:perf_hooks`); the registry is a structural interface. No contract shape, event, package
  or kernel API change.
