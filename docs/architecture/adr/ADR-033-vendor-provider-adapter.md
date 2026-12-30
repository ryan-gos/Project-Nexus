# ADR-033: Vendor OpenAI-compatible provider adapter

- **Status:** Accepted
- **Date:** 2026-12-27
- **Wave:** 05 (H1 — Vendor Provider Adapter)
- **Contract:** none (no contract shape, event or version change; provider contract remains `1.1.0`)
- **Related:** [ADR-013](./ADR-013-provider-runtime-contract-foundation.md), [ADR-016](./ADR-016-provider-runtime-service.md), [ADR-024](./ADR-024-provider-routing-and-reference-adapter.md), [ADR-031](./ADR-031-provider-conformance-and-fixtures.md)

## Context

Wave 04 delivered the `checkProviderAdapter` conformance kit and the recorded-fixture provider, but no vendor-shaped adapter existed for the OpenAI-compatible product surface. Wave 05 H1 adds `createVendorProviderFactory(options)`, producing a `ProviderFactory` for id `vendor.openai-compatible`.

The adapter is additive-only (no new top-level package, no version bump), imports only `@nexus/contracts`, and performs no network access by default. HTTP fetch is injectable through `options.fetch` so tests can record requests without touching the network.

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
- `allowInsecureHttp?: boolean` — defaults to `false`. When explicitly `true`, plain HTTP is permitted only for `localhost` names, IPv4 loopback/RFC1918 addresses, and IPv6 loopback/ULA addresses. Public HTTP remains rejected.
- `apiKey?: string` — used to build the auth header when supplied. The adapter does not read environment variables; callers are responsible for loading secrets through the configuration layer and injecting the value.
- `modelCatalog?: readonly string[]` — reserved for future catalog use.
- `auth?: { type?: "header" | "bearer" | "none"; headerName?: string }` — defaults to bearer header `Authorization`.
- `fetch?: typeof fetch` — injectable fetch; defaults to global fetch.
- `toolCallIdentity?: "incremental" | "repeated"` — defaults to `incremental`. In incremental mode non-empty streamed tool-call IDs and function names are appended as fragments. In repeated mode each non-empty value is treated as the complete identity; a conflicting later value is a protocol error. The adapter does not infer the mode.

### 4. Error mapping rules

- A thrown `fetch` maps to `ProviderError` with `details.category = "provider-failed"` and the original error as `cause`. No additional request is attempted.
- HTTP non-2xx maps to `ProviderError` with `details.category = "provider-failed"`, `details.status` set, and the response body retained as the cause.
- Malformed SSE JSON, in-band SSE `error` payloads, invalid streamed tool-call arguments/identity, and stream reader failures map to `ProviderError` with category `provider-failed`.
- An aborted stream maps to `ProviderError` with category `cancelled`. Reader cancellation is initiated on abort and during generator cleanup.

### 5. Behavior

- Before each network request, `baseUrl` is parsed using the URL API and validated: only HTTP(S) is accepted, embedded credentials/query/fragment are rejected, and HTTP requires the local/private allowlist above plus explicit opt-in. HTTPS remains the default. All request paths set `redirect: "error"`, rejecting redirects rather than forwarding credentials (including HTTPS-to-HTTP downgrade redirects).
- `listModels()` — `GET <baseUrl>/models`; maps `response.data[]` to `ModelMetadata[]` (`id`, `display_name`, `context_window`, `max_output_tokens`, input/output modalities, tool-calling and streaming flags). Entries without a non-empty id are skipped.
- `invoke()` — `POST <baseUrl>/chat/completions` with `{ model, messages, stream: false }`; maps message content, tool calls and model. OpenAI finish reasons `stop`/`length`/`tool_calls`/`content_filter`/`error`/`cancelled` map to canonical `stop`/`length`/`tool-calls`/`content_filter`/`error`/`cancelled`; unknown values map to `stop`. Usage counters are included only when finite and non-negative.
- `stream()` — `POST <baseUrl>/chat/completions` with `{ model, messages, stream: true }` and `Accept: text/event-stream`. SSE `data: {...}` frames map to `start`/`delta`/`tool-call`/`done`; tool-call fragments are accumulated by index and validated before any tool-call event is emitted.
  - `data: [DONE]` terminates successfully immediately.
  - Without `[DONE]`, a non-empty `finish_reason` is required before EOF can be considered successful. EOF without a finish reason throws `provider-failed` instead of emitting `done`.
  - On the first finish reason, a 250 ms grace window begins if usage has not yet arrived. A valid usage frame within the window completes the stream immediately. If the window expires, the reader is cancelled and the stream completes with whatever usage was received (possibly none). EOF after a finish reason also completes.
  - Malformed JSON and non-null in-band `error` payloads fail the stream. Abort rejects with category `cancelled`; abort/consumer cleanup cancels the reader, clears the timer and releases its lock.
- `healthCheck()` — returns `{ status: "healthy", checkedAt: ISO, message: "vendor adapter is ready" }` without network.
- `dispose()` — idempotent no-op.

### 6. Tests

`packages/cli/test/vendor-provider.test.ts` uses a fake recording fetch (no real network). Coverage includes auth, request mapping, model and usage mapping, streamed events and tool calls, malformed/error frames, abnormal EOF, usage grace handling, abort/consumer cancellation and reader cleanup, and the conformance kit using fake fetch.

### 7. Consequences

- No runtime dependencies; Node built-ins only.
- HTTP opt-in sends API keys and request data without transport encryption and is intended only for trusted local/private networks. Private-address allowlisting does not protect against untrusted network observers. Redirects are not followed, which may be incompatible with endpoints that rely on redirects.
- No contract version change; provider contract remains `1.1.0`.
