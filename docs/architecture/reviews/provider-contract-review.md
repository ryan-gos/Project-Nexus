# Provider Runtime Contract Review

**Status:** Wave 01.1 review (proposals are Wave 02, not accepted yet)
**Owner:** A3 — Architecture Contract Engineer
**Contract:** `provider` (currently 1.0.0 — see `packages/contracts/src/contract.ts:31`)
**Related:** [ADR-009](../adr/ADR-009-provider-runtime-contract-baseline.md), [ADR-006](../adr/ADR-006-adapter-abstractions.md), [dependency-graph.md](./dependency-graph.md)

> Everything marked **Proposed (Wave 02)** is a sketch only. No runtime code changes are made in Wave 01.1. All proposals below are additive and versioned.

## 1. Current state (what exists today)

| Symbol | Location | Notes |
| --- | --- | --- |
| `CapabilityDescriptor` | `packages/contracts/src/provider.ts:6` | `{ id, version, optional? }` — provider-level feature declaration |
| `CapabilityRegistry` | `packages/contracts/src/provider.ts:12` | `capabilities`, `supports(id, minVersion?)`, `require(id, minVersion?)` |
| `ProviderDeprecation` | `packages/contracts/src/provider.ts:18` | `since`, `sunsetDate?`, `message?` |
| `ProviderDescriptor` | `packages/contracts/src/provider.ts:24` | `id`, `name`, `version`, `contractVersion`, `capabilities`, `deprecated?` |
| `ProviderHealthStatus` / `ProviderHealth` | `packages/contracts/src/provider.ts:33`, `:37` | `healthy \| degraded \| unavailable` |
| `ProviderContext` | `packages/contracts/src/provider.ts:43` | `providerId`, `logger`, `config`, `events` |
| `ProviderAdapter` | `packages/contracts/src/provider.ts:50` | `descriptor`, optional `healthCheck()`, `dispose()` |
| `ProviderFactory` | `packages/contracts/src/provider.ts:56` | `providerId`, `create(config, context)` |
| `ProviderError` | `packages/contracts/src/errors.ts:149` | code `NEXUS_PROVIDER`, `retryable` flag, `details`, `cause` |
| `ProviderRegistry` / `CapabilitySet` | `packages/core/src/provider-registry.ts:91` / `:23` | register/unregister/has/list/create; adapter validation; contract-version gate at `:158` |
| `ProviderRegistered` / `ProviderCreated` events | `packages/contracts/src/events.ts:82-83` | payload `ProviderEventPayload` = `{ providerId }` (`:105`) |
| Provider id pattern | `packages/core/src/provider-registry.ts:21` | `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/` (core-local, not exported from contracts) |

**Summary:** Wave 01 ships a *registration and capability* boundary only. A provider adapter can be created, health-checked and disposed. There is no invocation surface: no model identity, no request/response, no streaming, no tool calls, no cancellation, and no error classification beyond a single code + `retryable` boolean.

## 2. Gaps

### G-P1 — No model identity or model reference types
There is no way to name a specific model. `ProviderDescriptor.id` names the provider (e.g. `acme`), not a model. No `ModelId`, no `ModelRef { providerId, modelId }`, no model listing (`listModels()`). Callers cannot pass "use provider X model Y" through any typed contract.

### G-P2 — No model capability descriptor
`CapabilityDescriptor` (`provider.ts:6`) describes *provider-level* capabilities (e.g. `chat.completion`, `tools`). Nothing describes *model-level* traits: context window, max output tokens, input/output modalities, tool-calling support, streaming, embedding dimension, pricing/limits. Selecting a model safely requires these, and they vary per model within one provider.

### G-P3 — No protocol adapter boundary, request/response abstraction, streaming, or tool calls
`ProviderAdapter` (`provider.ts:50`) exposes only `healthCheck` and `dispose`. There is no `invoke`/`complete`/`embed` method, no request envelope (messages, tools, sampling parameters), no response envelope (content, finish reason, usage, tool calls), no streaming chunk type (`AsyncIterable`), and no `ToolCall`/`ToolResult` shape. The "adapter" boundary stops at lifecycle.

### G-P4 — No timeouts or cancellation on the provider boundary
Provider contracts carry no `AbortSignal` or `timeoutMs`. `ProviderContext` (`provider.ts:43`) has no cancellation scope. (`AgentRunOptions` at `agent.ts:37` already has `signal`/`timeoutMs`, so the agent layer has a cancellation primitive that the provider layer cannot honour.)

### G-P5 — Error classification is a single code
Every provider failure is `ProviderError` (`NEXUS_PROVIDER`, `errors.ts:149`) with an optional `retryable` boolean. There is no category (rate-limit vs auth vs timeout vs cancelled vs invalid-request vs context-length vs unavailable) that retry/fallback logic can branch on. `ProviderRegistry.create` (`provider-registry.ts:135`) also re-wraps factory errors in a fresh `ProviderError`, losing the original code on the outer error (preserved only via `cause`).

### G-P6 — Invocation lifecycle is not observable
Only `nexus.core.provider.registered` / `.created` exist (`events.ts:82-83`), with payload `{ providerId }` (`:105`). No request-start / request-end / failure events, no model id or correlation id in payloads, no latency/token usage capture hooks.

### G-P7 — Provider id pattern lives in core, not contracts
`PROVIDER_ID_PATTERN` is private to `provider-registry.ts:21`. External provider packages (and the proposed model refs) cannot validate ids against the canonical rule from `@nexus/contracts`. Compare `MODULE_ID_PATTERN` which is exported from `module.ts:21`.

### G-P8 — Usage type is coupled to the agent domain
`TokenUsage` is defined in `agent.ts:12`. A provider response will need the same shape; importing it from the agent contract would create a Provider -> Agent edge (forbidden). It must move to a provider/shared contract first.

## 3. Proposed contract shapes (Wave 02 — additive, `provider@1.1.0`)

These are sketches for review. They add optional interfaces and types; no existing symbol in `provider.ts` changes shape.

```ts
// Proposed (Wave 02) — packages/contracts/src/provider.ts (additive)

/** Canonical provider id rule, moved from core so adapters can reuse it. */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

/** Opaque model identifier valid within a provider, e.g. "chat-large-2026". */
export type ModelId = string;

/** Fully qualified model reference crossing the provider boundary. */
export interface ModelRef {
  providerId: string;
  modelId: ModelId;
}

/** Model-level capabilities (distinct from provider-level CapabilityDescriptor). */
export interface ModelCapabilityDescriptor {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: readonly ("text" | "image" | "audio" | "file")[];
  outputModalities?: readonly ("text" | "image" | "audio" | "embedding")[];
  streaming?: boolean;
  toolCalling?: boolean;
  embeddingDimensions?: number;
}

export interface ModelDescriptor {
  readonly id: ModelId;
  readonly providerId: string;
  readonly version?: string;
  readonly capabilities: ModelCapabilityDescriptor;
  readonly deprecated?: ProviderDeprecation;
}

/** Minimal usage shape; supersedes importing TokenUsage from agent.ts. */
export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ProviderToolResult {
  toolCallId: string;
  content: string;
  isError?: boolean;
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: readonly ProviderToolCall[];
}

export interface ProviderRequest {
  model: ModelId;
  messages: readonly ProviderMessage[];
  tools?: readonly { name: string; description?: string; parameters?: Record<string, unknown> }[];
  /** Provider-agnostic sampling hints; adapters map what they support. */
  params?: Record<string, unknown>;
}

export interface ProviderResponse {
  model: ModelId;
  content: string;
  toolCalls?: readonly ProviderToolCall[];
  finishReason: "stop" | "length" | "cancelled" | "content_filter" | "tool_calls" | "error" | "unknown";
  usage?: ProviderUsage;
  metadata?: Record<string, unknown>;
}

/** Streaming chunk; consumers concatenate deltas and treat the final chunk as terminal. */
export interface ProviderStreamChunk {
  type: "text-delta" | "tool-call-delta" | "tool-call" | "usage" | "done" | "error";
  delta?: string;
  toolCall?: ProviderToolCall;
  usage?: ProviderUsage;
  error?: SerializedNexusError;
}

export interface ProviderInvokeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Correlation propagated to events/telemetry. */
  correlationId?: string;
}

/** Optional invocation surface added to ProviderAdapter (all optional → non-breaking). */
export interface ProviderInvoker {
  invoke?(request: ProviderRequest, options?: ProviderInvokeOptions): Promise<ProviderResponse>;
  stream?(request: ProviderRequest, options?: ProviderInvokeOptions): AsyncIterable<ProviderStreamChunk>;
  listModels?(): readonly ModelDescriptor[] | Promise<readonly ModelDescriptor[]>;
}

export type ProviderErrorCategory =
  | "invalid-request"
  | "authentication"
  | "permission"
  | "rate-limit"
  | "timeout"
  | "cancelled"
  | "context-length"
  | "content-filter"
  | "unavailable"
  | "internal";

/** Additive shape for ProviderError.details when classified. */
export interface ProviderErrorDetails {
  providerId?: string;
  modelId?: ModelId;
  category?: ProviderErrorCategory;
  retryAfterMs?: number;
  [key: string]: unknown;
}
```

**Error classification mapping (proposal):** keep the single code `NEXUS_PROVIDER` and express classification through `details.category` + `retryable` (`rate-limit`, `timeout`, `unavailable` → `retryable: true`; `authentication`, `permission`, `invalid-request`, `context-length`, `content-filter` → `retryable: false`; `cancelled` → `retryable: false`, category `cancelled`). Adding a helper `ProviderError.classify(category, ...)` is additive. A new error *code* is **not** proposed, to avoid fragmenting handler logic (see ADR-005).

**Adapter extension (proposal, additive):** `ProviderAdapter` gains optional members via `extends ProviderInvoker` or by listing the optional methods directly. Because they are optional, existing Wave 01 adapters remain valid; consumers must check `supports`/method presence before calling, and capability ids (`chat.completion`, `embeddings`, `tools`, `streaming`) gate which methods may be called.

**New events (proposal, additive):** `nexus.provider.request.started`, `nexus.provider.request.completed`, `nexus.provider.request.failed` under the `nexus.provider.` namespace (not `nexus.core.`), payload `{ providerId, modelId, correlationId?, durationMs?, usage?, error? }`.

## 4. Compatibility and evolution notes

- **Bump:** `provider` contract 1.0.0 → **1.1.0** (minor) for the additive types above. Update `ContractRegistry` (`contract.ts:31`), `DefaultCompatibilityMatrix` (`contract.ts:109`), `docs/architecture/contracts.md` and `forward-compatibility.md` in the implementing change.
- **Global `CONTRACT_VERSION`** (`version.ts:2`) is used for module registration and event-envelope versioning. It should **not** be bumped for a provider-domain additive change; per-domain versions in `ContractRegistry` are the right carrier.
- **Contract-version gate:** `ProviderRegistry.create` asserts the adapter's `contractVersion` against the global `CONTRACT_VERSION` (`provider-registry.ts:159`): `assertContractCompatible(required = CONTRACT_VERSION, provided = adapter.contractVersion)`. Under "same major, provided >= required" (`evaluateCompatibility`, `contract.ts:48`), an adapter built to `1.1.0` is *consumer-ahead* of the required `1.0.0` and is rejected with `ContractError` (`consumer-ahead`). In Wave 02 the gate must require the **domain** version (`ContractRegistry.provider`) once adapters declare the domain `contractVersion`, so additive domain minors stay compatible.
- **New adapter methods are optional**, so no existing implementer breaks. Requiring a previously-optional method later would be a **major** change.
- **Moved symbols:** if `PROVIDER_ID_PATTERN` and `TokenUsage`/usage are exported from contracts in Wave 02, keep the old locations re-exporting until the next major (deprecation policy, `forward-compatibility.md` §7).
- **Unknown fields:** consumers must ignore unknown `ProviderResponse.metadata` and `ModelCapabilityDescriptor` fields; adapters must ignore unknown `params`.
- **Dependency:** these shapes import only `config`, `events`, `logger`, `version`, `errors` — never `agent` or `session` (see [dependency-graph.md](./dependency-graph.md)).

## 5. Wave 02 follow-ups (not implemented here)

1. Add `ModelRef`, `ModelDescriptor`, `ProviderRequest/Response/StreamChunk`, `ProviderInvokeOptions`, optional `ProviderAdapter.invoke/stream/listModels`, and `ProviderErrorCategory` (provider@1.1.0).
2. Export `PROVIDER_ID_PATTERN` from `@nexus/contracts`; core imports it instead of defining it.
3. Introduce `ProviderRegistry.invoke`/`invokeStream` or a provider runtime module (`NexusModule`) that resolves `ModelRef`, enforces timeouts/cancellation and emits `nexus.provider.*` events.
4. Move `TokenUsage` into the provider/shared contract and alias it in `agent.ts`.
5. Add contract tests for the new types and a classification test for `ProviderError`.
