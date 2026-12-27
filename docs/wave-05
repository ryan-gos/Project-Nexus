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
  baseUrl?: string;                 // default https://api.openai.com/v1
  apiKey?: string;                  // default process.env.VENDOR_API_KEY
  modelCatalog?: readonly string[]; // reserved
  auth?: { type?: VendorAuthType; headerName?: string }; // default bearer Authorization
  fetch?: typeof fetch;             // injectable; default node:fetch
}

const vendorProviderDescriptor: ProviderDescriptor; // id vendor.openai-compatible

function createVendorProviderFactory(options?: VendorProviderOptions): ProviderFactory;
```

Descriptor:

| Field | Value |
| --- | --- |
| `id` | `vendor.openai-compatible` |
| `name` | Vendor OpenAI-compatible provider |
| `version` | `1.0.0` |
| `contractVersion` | `1.1.0` |
| `capabilities` | `chat.completion@1.0.0`, `tools@1.0.0` (optional), `streaming@1.0.0` (optional) |

## Behavior

- `listModels()` — `GET <baseUrl>/models`; maps `response.data[]` to `ModelMetadata[]`.
- `invoke()` — `POST <baseUrl>/chat/completions` (`stream: false`); maps `choices[0].message.content` → `content`, `finish_reason` → `finishReason`, `tool_calls[]` → `toolCalls`, `usage.*` tokens → `usage.*` non-negative fields.
- `stream()` — `POST <baseUrl>/chat/completions` (`stream: true`, `Accept: text/event-stream`); parses OpenAI SSE `data: {...}` lines into `start`/`delta`/`done` events; `data: [DONE]` terminates.
- `healthCheck()` — returns `healthy` without network.
- `dispose()` — idempotent no-op.

## Auth/error mapping rules

- Thrown `fetch` → `ProviderError`, `details.category = "provider-failed"`, `cause` preserved; no retry.
- HTTP non-2xx → `ProviderError`, `details.category = "provider-failed"`, `details.status` set; `cause` carries body text.
- `auth.header` sends `apiKey` under `headerName`; `auth.bearer` sends `Bearer <apiKey>`; `auth.none` sends no header. Defaults to bearer `Authorization`.

## Validation

- `npm run build`
- `node --disable-warning=ExperimentalWarning --test packages/cli/test/vendor-provider.test.ts packages/core/test/provider-conformance.test.ts`
- `npm run verify` (root boundary pins may fail for new `packages/*/src` files; report exact assertions, do not edit `tests/*`)
- `npm run format`
- Commit: `feat(provider): vendor-shaped OpenAI-compatible adapter with injectable fetch (Wave 05 H1)`; do not push.
