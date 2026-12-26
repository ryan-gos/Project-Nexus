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
