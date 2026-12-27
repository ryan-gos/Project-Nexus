# ADR-033: Vendor OpenAI-compatible provider adapter

- **Status:** Accepted
- **Date:** 2026-12-27
- **Wave:** 05 (H1 — Vendor Provider Adapter Engineer)
- **Contract:** none (no contract shape, event or version change; provider contract remains `1.1.0`)
- **Related:** [ADR-013](./ADR-013-provider-runtime-contract-foundation.md), [ADR-016](./ADR-016-provider-runtime-service.md), [ADR-024](./ADR-024-provider-routing-and-reference-adapter.md), [ADR-031](./ADR-031-provider-conformance-and-fixtures.md)

## Context

Wave 04 delivered the `checkProviderAdapter` conformance kit and the recorded-fixture provider, but no vendor-shaped adapter existed for the OpenAI-compatible product surface. Wave 05 H1 adds one: `createVendorProviderFactory(options)` producing a `ProviderFactory` for id `vendor.openai-compatible`.

The adapter must be additive-only (no new top-level package, no version bump), import only `@nexus/contracts`, and perform no network access by default. HTTP fetch is injectable through `options.fetch` so tests can record requests without touching the network.

## Decision

### 1. New adapter module

`packages/cli/src/providers/vendor-provider.ts` exports:

- `createVendorProviderFactory(options?: VendorProviderOptions): ProviderFactory`
- `vendorProviderDescriptor: ProviderDescriptor` (id `vendor.openai-compatible`, contractVersion `1.1.0`)

### 2. Descriptor

```ts
{
  id: "vendor.openai-compatible",
  name: "Vendor OpenAI-compatible provider",
  version: "1.0.0",
  contractVersion: "1.1.0",
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "tools", version: "1.0.0", optional: true },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
}
```

### 3. Options

`VendorProviderOptions`:
- `baseUrl?: string` — defaults to `https://api.openai.com/v1`; trailing slashes trimmed.
- `apiKey?: string` — used to build the auth header; falls back to `process.env.VENDOR_API_KEY`.
- `modelCatalog?: readonly string[]` — reserved for future catalog use.
- `auth?: { type?: "header" | "bearer" | "none"; headerName?: string }` — defaults to bearer header `Authorization`.
- `fetch?: typeof fetch` — injectable fetch; defaults to `node:fetch`. Adapters call `options.fetch` when provided else global fetch. Tests inject a recording fake fetch.

### 4. Error mapping rules

- A thrown `fetch` maps to `ProviderError` with `details.category = "provider-failed"` and `cause` set to the underlying error. No additional request is attempted.
- HTTP non-2xx maps to `ProviderError` with `details.category = "provider-failed"`, `details.status` set to the response status, and `cause` set to an `Error` carrying the body text.
- All request failures propagate `cause` per the error model.

### 5. Behavior

- `listModels()` — `GET <baseUrl>/models`; maps `response.data[]` to `ModelMetadata[]` (id, display_name, context_window, max_output_tokens, input_modalities, output_modalities, tool_calling, streaming). Skips entries without a non-empty id.
- `invoke()` — `POST <baseUrl>/chat/completions` with `{ model, messages, stream: false }`; maps `choices[0].message.content` to `content`, `choices[].finish_reason` to `finishReason` (OpenAI `stop`/`length`/`tool_calls`/`content_filter`/`error`/`cancelled` → canonical `stop`/`length`/`tool-calls`/`content_filter`/`error`/`cancelled`, unknown → `stop`), `tool_calls[]` to `toolCalls`, `usage.prompt_tokens`/`completion_tokens`/`total_tokens` to `usage.inputTokens`/`outputTokens`/`totalTokens` (non-negative finite only).
- `stream()` — `POST <baseUrl>/chat/completions` with `{ model, messages, stream: true }`; `Accept: text/event-stream`; parses OpenAI SSE `data: {...}` lines into `start`/`delta`/`done` events; `data: [DONE]` terminates. Missing body yields `provider-failed`.
- `healthCheck()` — returns `{ status: "healthy", checkedAt: ISO }` without network.
- `dispose()` — idempotent no-op.

### 6. Tests

`packages/cli/test/vendor-provider.test.ts` uses a fake recording fetch (no real network): asserts auth header correctness, request body model/messages, `listModels` mapping, `invoke` mapping including `finishReason`/non-negative `usage` fields, stream mapping `start`/`delta`/`done`, `healthCheck` healthy/unavailable, fetch throw → `ProviderError` category `provider-failed` with `cause`, and capability check `chat.completion` present. Runs `checkProviderAdapter` against the adapter (fake fetch) asserting `ok=true`.

### 7. Consequences

- Boundary pins trip for two new `packages/*/src` files; `tests/*` are not edited (per AGENTS.md rule and prior wave practice — reported to conductor).
- No runtime dependencies; Node built-ins only.
- No contract version change; provider contract remains `1.1.0`.
