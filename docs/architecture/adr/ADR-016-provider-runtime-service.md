# ADR-016: Provider runtime service (model catalog, adapter lifecycle, dispatch)

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-B (Provider Runtime, B1)
- **Contract:** `provider@1.1.0` (no contract shape change)
- **Related:** [ADR-006](./ADR-006-adapter-abstractions.md), [ADR-009](./ADR-009-provider-runtime-contract-baseline.md), [ADR-013](./ADR-013-provider-runtime-contract-foundation.md), [provider-runtime-foundation.md](../reviews/provider-runtime-foundation.md)

## Context

Wave 02-A shipped the provider contract (`provider@1.1.0`) and three stateless helpers in
`packages/core/src/provider-runtime.ts` (`validateProviderRequest`, `invokeProvider`,
`collectProviderStream`). They operate on an adapter passed directly by the caller. Nothing yet
tracks created adapters, caches model metadata from `ProviderAdapter.listModels`, enforces the
`chat.completion` capability for dispatch, or reports invocation outcomes to the kernel's
logger/metrics/diagnostics services. Wave 02-B needs a minimal, testable service that ties the
existing `ProviderRegistry`, the provider contract and the Wave 02-A helpers together without
adding a package, a runtime dependency, a new event type or a contract shape change.

## Decision

1. **`ProviderRuntime` class** in `packages/core/src/provider-runtime.ts` (exported from
   `@nexus/core`, additive alongside the existing helpers). Constructor takes
   `{ registry, logger?, diagnostics?, metrics? }`; only `registry` is required and missing
   logger/diagnostics/metrics fall back to no-ops so the service is testable standalone. A
   missing registry throws `ProviderError` category `invalid-request`.
2. **Dependency direction unchanged:** `provider-runtime.ts` still imports only
   `@nexus/contracts` (plus the `node:perf_hooks` builtin for durations). The registry is typed
   through the structural `ProviderRuntimeRegistry` interface (`has`, `list`, `create`),
   which `ProviderRegistry` satisfies. Observability uses the existing contract interfaces
   `Logger`, `DiagnosticSink` and `MetricsRecorder`; core does not import
   `@nexus/infrastructure` from this module. `Provider` never imports `Agent` or `Session`.
3. **Model catalog / discovery.**
   - `refreshModels(providerId?)` reads `adapter.listModels()` from already-created adapters
     (one provider when given, all created adapters otherwise), validates each entry
     (`providerId` must equal the adapter's id, `modelId` must be a non-empty string; non-object
     entries are skipped), deduplicates by `providerId + modelId` (first entry wins) and replaces
     the cached catalog for that provider. Adapters without `listModels` cache an empty list.
     A targeted refresh for a provider without a created adapter, or a `listModels` failure,
     throws `ProviderError` (categories `invalid-request` and `provider-failed` with `cause`
     preserved, respectively). Returns the freshly cached models.
   - `listModels(providerId?)` and `modelsForProvider(providerId)` return copies of the cached
     metadata (empty array when unknown/unrefreshed).
   - `resolveModel(ref)` returns cached `ModelMetadata` or `undefined`; `requireModel(ref)`
     throws `ProviderError` category `invalid-request` with `{ providerId, modelId }` details
     and a message naming `providerId/modelId`.
4. **Adapter lifecycle.** `createAdapter(providerId, config?)` delegates to
   `registry.create(providerId, config)` (the registry keeps its existing descriptor validation
   and provider-domain contract gate) and tracks the adapter. Re-creation creates the new adapter
   first, then disposes the previous one and clears that provider's catalog; if disposing the
   previous adapter fails the replacement is disposed best-effort and the error is thrown.
   `disposeAdapter(providerId)` returns `false` when no adapter exists, otherwise forgets the
   adapter and catalog and calls `dispose()`. `disposeAll()` forgets all adapters and attempts
   every `dispose()`, aggregating failures into one `ProviderError` (`details.failures`,
   category `provider-failed`). A dispose failure is wrapped as `ProviderError` category
   `provider-failed` with `cause` preserved and captured in diagnostics.
5. **Dispatch rules (invoke/stream).**
   - **Adapter required:** `invoke(request, options?)` and `stream(request, options?)` validate
     the request first, then require an adapter created via `createAdapter()`; otherwise
     `ProviderError` category `invalid-request` whose message tells the caller to create the
     adapter first. There is no implicit auto-create.
   - **Capability rule:** if the adapter descriptor declares any capabilities it must declare
     `chat.completion`; otherwise dispatch fails with `ProviderError` message
     `Missing capability "chat.completion"` (category `invalid-request`, details
     `capability`/`available`/`method`). Adapters that declare no capabilities are treated as
     unconstrained so Wave 01 adapters remain usable. The check applies to both `invoke` and
     `stream` (the `streaming` capability is not enforced separately in Wave 02-B).
   - **Unknown-model rule:** when the provider's cached catalog is non-empty, a request whose
     `modelId` is not listed is rejected with `ProviderError` category `invalid-request`
     (details `providerId`/`modelId`). Before a catalog is refreshed, or when it is empty, any
     model id is allowed.
   - Dispatch then delegates to `invokeProvider` / `collectProviderStream`, preserving their
     error mapping: timeout -> `timeout` (retryable), abort -> `cancelled`,
     adapter/stream errors -> `provider-failed` (or the adapter's classified category), missing
     optional method -> `invalid-request`.
6. **Observability.** After preconditions pass, `invoke` observes
   `nexus.provider.invoke.duration` and `stream` observes `nexus.provider.stream.duration`
   (milliseconds via `metrics.observe` with labels `{ providerId, modelId, outcome }`,
   `outcome: success | error`) only when `metrics` is provided. Dispatch failures (including
   `listModels` and dispose failures) are recorded to `diagnostics` when provided
   (`severity: "error"`, `code`, `message`, `moduleId: "nexus.provider-runtime"`, context
   `{ providerId, modelId, method, category }`, serialized error). `logger` receives an
   `info` entry on adapter create and successful invoke/stream and a `warn` on failure.
7. **Optional module wrapper.** `createProviderRuntimeModule(runtime)` returns a `NexusModule`
   (`descriptor.id = "nexus.core.provider-runtime"`, `provides =
   ["nexus.core.providerRuntime"]`) that registers the runtime as the
   `nexus.core.providerRuntime` kernel service on `init` (when free) and calls
   `runtime.disposeAll()` on `dispose`. No kernel API, service key or event type is changed.
8. **Additive only.** No existing export is removed or renamed and no contract shape, test
   baseline or package dependency changes; `validateProviderRequest`, `invokeProvider` and
   `collectProviderStream` keep their behavior.

## Consequences

- Consumers get a single service to create/dispose adapters, refresh and query model metadata
  and invoke or stream with consistent precondition checks and observability hooks.
- Standalone tests can construct `ProviderRuntime` with a structural fake registry and no
  infrastructure dependencies; integration tests wire it to `NexusKernel.providers`.
- Precondition failures (missing adapter, missing capability, unlisted model, invalid request)
  are not observed in metrics/diagnostics; they are caller errors. Dispatch failures are.
- Model catalogs are in-memory per runtime instance and are cleared when an adapter is disposed
  or replaced; persistence and routing across providers remain future work.
- `nexus.provider.*` runtime events, usage metrics and vendor adapters remain future work.
