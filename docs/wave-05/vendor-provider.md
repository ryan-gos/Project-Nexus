# Wave 05 — Vendor OpenAI-compatible provider adapter (H1)

**Status:** Implemented
**Owner:** H1 — Vendor Provider Adapter Engineer
**ADR:** [ADR-033](../architecture/adr/ADR-033-vendor-provider-adapter.md)
**Scope:** additive vendor-shaped provider in `@nexus/cli`; imports only `@nexus/contracts`; no runtime dependencies; no network at runtime.

## Delivered

| Area | Location |
| --- | --- |
| Vendor provider factory + adapter | `packages/cli/src/providers/vendor-provider.ts` |
| Vendor provider tests | `packages/cli/test/vendor-provider.test.ts` |

## New additive API surface

`@nexus/cli` module `packages/cli/src/providers/vendor-provider.ts`:

```ts
type VendorAuthType = "header" | "bearer" | "none";

interface VendorProviderOptions {
  toolCallIdentity?: "incremental" | "repeated"; // default incremental
  baseUrl?: string;                 // default https://api.openai.com/v1
  allowInsecureHttp?: boolean;      // default false; local/private HTTP only
  apiKey?: string;                  // optional; injected by caller (no env lookup)
  modelCatalog?: readonly string[]; // reserved
  auth?: { type?: VendorAuthType; headerName?: string }; // default bearer Authorization
  fetch?: typeof fetch;             // injectable; default global fetch
}

const vendorProviderDescriptor: ProviderDescriptor; // id vendor.openai-compatible

function createVendorProviderFactory(options?: VendorProviderOptions): ProviderFactory;
```

For streamed tool-call identity fields (`id` and `function.name`), `incremental` appends non-empty fragments; `repeated` treats each value as the complete identity and rejects a changed value. The mode is explicit and is never inferred from provider data.

## Descriptor

| Field | Value |
| --- | --- |
| `id` | `vendor.openai-compatible` |
| `name` | Vendor OpenAI-compatible provider |
| `version` | `1.0.0` |
| `contractVersion` | `1.1.0` |
| `capabilities` | `chat.completion@1.0.0`, `tools@1.0.0` (optional), `streaming@1.0.0` (optional) |

## Behavior

- `listModels()` — `GET <baseUrl>/models`; maps `response.data[]` to `ModelMetadata[]`, skipping entries without a non-empty `id`.
- `invoke()` — `POST <baseUrl>/chat/completions` (`stream: false`); maps message content, finish reason, tool calls, model and non-negative finite usage counters.
- `stream()` — `POST <baseUrl>/chat/completions` (`stream: true`, `Accept: text/event-stream`); parses SSE `data:` frames into `start`/`delta`/`tool-call`/`done` events. Tool-call fragments are accumulated by index and validated before emission. Missing/invalid tool identity or malformed/non-object arguments fail the stream.
- A `data: [DONE]` frame completes immediately. Otherwise, a `finish_reason` is required before EOF can be treated as a successful completion; EOF without it is a `provider-failed` error, not a successful `done`.
- When a finish reason arrives before usage, the adapter waits up to **250 ms** for a usage frame. If usage arrives, it completes immediately; if the grace period expires, it cancels the reader and completes with the usage available (which may be absent). A stream that reaches EOF after a finish reason also completes.
- Malformed SSE JSON and in-band `error` payloads become `ProviderError` (`provider-failed`). A missing response body or reader failure also fails the request.
- Abort signals produce a `cancelled` `ProviderError`; abort and consumer cleanup cancel the response reader, clear the grace timer, and release the reader lock.
- `healthCheck()` — returns `healthy` without network.
- `dispose()` — idempotent no-op.
- `baseUrl` is parsed and validated before each request. HTTPS is the default and HTTP is rejected unless `allowInsecureHttp: true` is set. Opted-in HTTP is limited to `localhost` names, IPv4 loopback and RFC1918 addresses, and IPv6 loopback/ULA addresses; public and other addresses remain rejected. URLs with credentials, query strings, fragments, invalid syntax, or protocols other than HTTP(S) are rejected.
- All authenticated requests use `redirect: "error"`; redirects are not followed, including HTTPS-to-HTTP redirects, so authentication headers cannot be forwarded to a redirect target.

**Security note:** HTTP opt-in sends API keys and request data without transport encryption. Use it only on trusted local/private networks. Private-address validation does not make an untrusted network safe.

## Auth/error mapping rules

- Thrown `fetch` → `ProviderError`, `details.category = "provider-failed"`, original `cause` preserved; no retry.
- HTTP non-2xx → `ProviderError`, `details.category = "provider-failed"`, `details.status` set; response body is retained as the cause.
- `auth.header` sends `apiKey` under `headerName`; `auth.bearer` sends `Bearer <apiKey>`; `auth.none` sends no auth header. Defaults to bearer `Authorization`.

## Validation

- `npm run build`
- `node --disable-warning=ExperimentalWarning --test packages/cli/test/vendor-provider.test.ts packages/core/test/provider-conformance.test.ts`
- `npm run verify` (root boundary pins may fail for new `packages/*/src` files; report exact assertions, do not edit `tests/*`)
- `npm run format`
- Commit: `feat(provider): vendor-shaped OpenAI-compatible adapter with injectable fetch (Wave 05 H1)`; do not push.
