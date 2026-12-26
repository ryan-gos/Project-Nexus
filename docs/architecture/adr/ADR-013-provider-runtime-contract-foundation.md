# ADR-013: Provider runtime contract foundation

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-A (Contract Infrastructure & Runtime Foundation)
- **Contract:** `provider` (additive, `provider@1.1.0`)
- **Related:** [ADR-006](./ADR-006-adapter-abstractions.md), [ADR-009](./ADR-009-provider-runtime-contract-baseline.md), [provider-contract-review.md](../reviews/provider-contract-review.md)

## Context

Wave 01 shipped provider registration, capability detection and adapter lifecycle only
(`ProviderDescriptor`, `ProviderContext`, `ProviderAdapter` with optional `healthCheck`/`dispose`,
`ProviderFactory`, `ProviderRegistry`). The Wave 01.1 provider contract review (G-P1..G-P8)
identified the missing invocation surface: no model identity, no request/response envelope, no
streaming events, no tool-call shapes, no timeout/cancellation options and no error category.
Wave 02-A needs a minimal runnable foundation that later routing, vendor adapters and agent
runtimes can build on, without breaking any Wave 01 adapter or consumer.

## Decision

1. **Additive provider contract (`provider@1.1.0`)** in `packages/contracts/src/provider.ts`.
   New types only; every Wave 01 interface, field and signature is unchanged:
   - Identity and discovery: `ModelId`, `ModelRef` (`providerId`, `modelId`, optional `variant`),
     `ModelCapabilityDescriptor`, `ModelMetadata`.
   - Messages and tools: `ProviderContentPart` (`text` | `image` | `file`), `ProviderMessageRole`,
     `ProviderMessageRoles`, `ProviderMessage`, `ToolDefinition`, `ToolCall`, `ToolCallResult`.
   - Invocation envelope: `ProviderRequest`, `ProviderResponse`, `ProviderFinishReason`,
     `ProviderFinishReasons`, `ProviderTokenUsage` (provider-owned; never imported from
     `agent.ts`), `ProviderStreamEvent`, `ProviderInvokeOptions`.
   - Error classification: `ProviderErrorCategory`, `ProviderErrorCategories`. The single code
     `NEXUS_PROVIDER` is kept; classification lives in `details.category` + `retryable`
     (`rate-limit`, `timeout`, `unavailable` retryable; others not retryable by default).
2. **Adapter optionality:** `ProviderAdapter` gains only optional members — `invoke?(request, options?)`,
   `stream?(request, options?)`, `listModels?(options?)`. Wave 01 adapters that implement only
   `descriptor`/`healthCheck`/`dispose` remain valid. Requiring any of them later is a major change.
3. **Minimal runtime skeleton** in `packages/core/src/provider-runtime.ts` (exported from
   `@nexus/core`), depending only on `@nexus/contracts`:
   - `validateProviderRequest(request)` — throws `ProviderError` with
     `details.category: "invalid-request"` and `details.issues` (`{ path, message }[]`) for invalid
     model refs, empty/invalid messages or content parts, and tool definitions without a name.
   - `invokeProvider(adapter, request, options?)` — validates, enforces `timeoutMs` and `signal` by
     racing the adapter call against a guard timer/abort (the internal signal is also aborted so
     cooperative adapters can cancel; non-cooperative adapters cannot hang the caller). Maps
     timeout -> `timeout` (retryable), caller abort -> `cancelled`, adapter failure ->
     `provider-failed` with `cause` preserved; a `ProviderError` thrown by the adapter is kept
     as-is when classified and wrapped with `provider-failed` (cause preserved) when not. A
     missing `invoke` method yields `invalid-request` with a clear message.
   - `collectProviderStream(adapter, request, options?)` — validates, requires `stream`, yields
     events, stops on abort/timeout with the same categories, wraps iterator failures, and maps a
     terminal `error` event to `ProviderError` using its `message`/`category`/`retryable`
     (default category `provider-failed`).
4. **Dependency direction:** the provider contract imports only shared primitives
   (`config`, `events`, `logger`, `version`) and never `agent` or `session`; the runtime imports
   only `@nexus/contracts`. `Provider` never imports `Agent`/`Session`, so the contract graph
   stays acyclic (`shared, session, provider, agent`).
5. **Scope limits:** no new package, no runtime dependency, no `package.json` version change, no
   new event types and no contract-version registry edit in this change. The
   `ContractRegistry`/`DefaultCompatibilityMatrix` bump to `provider@1.1.0` and the provider gate
   change are owned by the registry/gate workstream (A1); the runtime here does not depend on them
   and existing `1.0.0` adapters keep working through `ProviderRegistry`.

## Consequences

- Existing adapters and tests compile and pass unchanged; consumers check
  `typeof adapter.invoke === "function"` (or declared capabilities) and receive a clear
  `ProviderError` when an optional method is missing.
- Callers get deterministic timeout/cancellation semantics and a stable error category taxonomy
  even when an adapter ignores the abort signal.
- Streaming consumers see `start`/`delta`/`tool-call`/`done` events in adapter order; `error`
  events are surfaced as rejections rather than silently ending the stream.
- Routing, model resolution across providers, `nexus.provider.*` events, metrics and vendor
  adapters remain future work and can be layered on these types and helpers.
