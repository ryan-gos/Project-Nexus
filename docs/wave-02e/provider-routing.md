# Wave 02-E — Provider Routing, Reference Adapter and Kernel Event Wiring (E1)

**Status:** Implemented
**Scope:** additive `ProviderRuntime` routing, reference `echo.echo-provider` adapter, kernel
composition provider-event wiring
**ADR:** [ADR-024](../architecture/adr/ADR-024-provider-routing-and-reference-adapter.md)

## Delivered

| Area | Location |
| --- | --- |
| Default provider (option + setter/getter) | `packages/core/src/provider-runtime.ts` |
| `resolveRoute()`, route-string parser, `routes()`, `refreshAllModels()`, `refreshErrors()`, `attachEvents()` | `packages/core/src/provider-runtime.ts` |
| `providerEvents` composition option + `wireProviderEvents()` | `packages/core/src/session-composition.ts` |
| `providerEvents` thread-through | `packages/core/src/composition.ts` |
| Reference echo provider factory/descriptor | `packages/cli/src/providers/echo-provider.ts` |
| Routing + composition event tests | `packages/core/test/provider-routing.test.ts` |
| Echo provider end-to-end tests | `packages/cli/test/echo-provider.test.ts` |

## New additive API surface

`@nexus/core` (`provider-runtime.ts`):

```ts
interface ProviderRuntimeOptions {
  // existing: registry, logger?, diagnostics?, metrics?, events?
  defaultProvider?: string;
}

class ProviderRuntime {
  attachEvents(events: EventPublisher | undefined): void;
  setDefaultProvider(providerId: string | null | undefined): void;
  defaultProvider(): string | undefined;
  resolveRoute(model?: ModelRef | string | undefined): { providerId: string; modelId: string; variant?: string };
  routes(): { providerId: string; models: readonly ModelMetadata[] }[];
  refreshAllModels(): Promise<number>;
  refreshErrors(): { providerId: string; error: ProviderError }[];
}

// Result shapes are structural (not exported as standalone symbols):
//   resolveRoute(): { providerId: string; modelId: string; variant?: string }
//   routes(): { providerId: string; models: readonly ModelMetadata[] }[]
//   refreshErrors(): { providerId: string; error: ProviderError }[]
```

`@nexus/core` (`session-composition.ts`):

```ts
interface CompositionOptions {
  // existing: ...
  providerEvents?: boolean; // default true
}

// internal helper in session-composition.ts (not exported; no new package export)
```

`@nexus/cli` source module `packages/cli/src/providers/echo-provider.ts` (not re-exported from
`packages/cli/src/index.ts`; owned by E2):

```ts
const echoProviderDescriptor: ProviderDescriptor;
function createEchoProviderFactory(): ProviderFactory;
```

## Routing rules (decided)

- `resolveRoute(undefined)` requires a default provider with a non-empty cached catalog and
  picks its first listed model; empty catalogs never resolve to an empty model id.
- Strings: `"provider/model"` or `"provider/model@variant"` (last `@` splits the variant);
  whitespace/empty segments rejected.
- ModelRef: non-empty `providerId`/`modelId`, optional non-empty `variant`.
- Provider must be registered in the runtime registry.
- Non-empty provider catalog enforces membership; empty/unrefreshed catalog allows any non-empty
  model id (same rule as `invoke`/`stream`).
- All rejections are `ProviderError` category `invalid-request` with structured details.
- `routes()` lists registered providers with a created adapter, in registry order, with copies
  of cached models.
- `refreshAllModels()` counts providers refreshed successfully (adapters without `listModels`
  count as refreshed with `[]`) and collects failures in `refreshErrors()`; it never throws for
  adapter failures.

## Echo reference provider

- id `echo.echo-provider`, descriptor contractVersion `1.1.0`, capabilities
  `chat.completion@1.0.0`, optional `tools@1.0.0`, optional `streaming@1.0.0`.
- Models: `echo-small` (8192/1024), `echo-large` (32768/4096), `toolCalling: false`,
  `streaming: true`.
- `invoke` echoes the last user message (string or text parts), `finishReason: "stop"`, usage
  = character counts (input = output = content length, total = 2x), `model` echoed.
- `stream`: `start` -> one `delta` per whitespace-delimited word preserving spacing ->
  `done` with the same response as `invoke`.
- `healthCheck`: healthy with ISO timestamp; `dispose`: idempotent no-op.
- Imports only `@nexus/contracts`; deterministic; no network.

## Kernel event wiring

`createKernelComposition()` wires `kernel.events` onto the kernel-owned `ProviderRuntime`
in place via `attachEvents()` (default `providerEvents: true`). `providerEvents: false` leaves
the runtime silent. Service identity (`getProviderRuntime(kernel) === kernel.providerRuntime`)
and kernel shutdown/disposal ownership are unchanged. `kernel.ts` stayed out of scope, so direct
`new NexusKernel()` construction does not wire events automatically.

## Validation

- `npm run build`
- `node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts packages/cli/test/*.test.ts`
- `npm run verify`
- `npm run format`
