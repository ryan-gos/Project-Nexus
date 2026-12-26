# ADR-024: Provider routing, reference echo adapter and kernel event wiring

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-E (E1 — Provider Routing Engineer)
- **Contract:** none (no contract shape, event or version change)
- **Related:** [ADR-013](./ADR-013-provider-runtime-contract-foundation.md), [ADR-016](./ADR-016-provider-runtime-service.md), [ADR-019](./ADR-019-kernel-provider-runtime-composition.md), [ADR-022](./ADR-022-runtime-domain-events-and-session-bridge.md)

## Context

Wave 02-B shipped `ProviderRuntime` (catalog, adapter lifecycle, dispatch) and Wave 02-D added
`nexus.provider.request.*` events, but three product-surface gaps remained:

1. Consumers had to build `ModelRef` values by hand; there was no default provider, no
   route-string parsing, no aggregate route view and no bulk catalog refresh that tolerates one
   failing adapter.
2. There was no reference `ProviderFactory` demonstrating the provider contract end to end
   without network access.
3. The kernel-owned `ProviderRuntime` constructed in `NexusKernel` was built without
   `events`, so `nexus.provider.request.*` events never fired under kernel composition unless
   the caller constructed a separate runtime.

## Decision

### 1. ProviderRuntime routing additions (additive)

All signatures are new members of `ProviderRuntime` / `ProviderRuntimeOptions` in
`packages/core/src/provider-runtime.ts`; existing catalog, lifecycle and dispatch semantics are
unchanged and routing never bypasses the created-adapter requirement of `invoke()`/`stream()`.

- `ProviderRuntimeOptions.defaultProvider?: string` — applied in the constructor only when the
  registry has the provider; an unknown or empty id is ignored with a logger warning so a
  misconfigured default never prevents runtime construction.
- `setDefaultProvider(providerId: string | null | undefined): void` — clears the default for
  `null`/`undefined`; otherwise the value must be a non-empty string naming a registered
  provider, else `ProviderError` category `invalid-request` (details `providerId`).
- `defaultProvider(): string | undefined`.
- `resolveRoute(model?: ModelRef | string | undefined)` returning the structural shape
  `{ providerId: string; modelId: string; variant?: string }` (result shapes are NOT exported as
  separate symbols so the package public export set stays unchanged).
  Routing rules decided:
  - `undefined` selects the default provider and the **first listed model** of its cached
    catalog. A default provider without a cached non-empty catalog is rejected with
    `invalid-request`; the router never synthesizes an empty model id (an empty `modelId` is
    invalid for `ProviderRequest`). Callers must refresh models first or pass an explicit route.
  - A string must be `"provider/model"` or `"provider/model@variant"` (last `@` in the model
    segment separates the variant); surrounding whitespace and empty segments are rejected.
  - A `ModelRef` object requires non-empty `providerId`/`modelId` and an optional non-empty
    `variant`.
  - The provider must be registered in the registry (`has()`).
  - The unknown-model rule matches dispatch: when the provider's cached catalog is non-empty the
    model must be listed (details include `providerId`, `modelId`, `available`); when the
    catalog is empty/unrefreshed any non-empty model id is accepted.
  - Every rejection is `ProviderError` with `details.category = "invalid-request"` and
    structured details (`providerId`, `modelId`, `route`, `available`).
- `routes()` returning `{ providerId: string; models: readonly ModelMetadata[] }[]` — one entry per provider that is currently registered **and** has a created
  adapter (the refreshable set), in registry order, with copies of its cached models (empty when
  never refreshed).
- `refreshAllModels(): Promise<number>` — walks every created adapter, reusing
  `refreshModels(providerId)` per provider. Failures are collected, never thrown: adapters
  without `listModels` count as refreshed with an empty catalog, a `listModels` failure is
  captured (and diagnosed as in `refreshModels`) and the sweep continues. Returns the number of
  providers refreshed successfully. Errors from the most recent sweep are exposed as copies via
  `refreshErrors()` (`{ providerId: string; error: ProviderError }[]`) and reset on the next
  sweep (the list is cleared/replaced, no exceptions).
- `attachEvents(events: EventPublisher | undefined): void` — additive setter for the optional
  event publisher used by `nexus.provider.request.*` emission (see §3).

### 2. Reference echo adapter

New `packages/cli/src/providers/echo-provider.ts` (composition root; imports only
`@nexus/contracts`, never `@nexus/core`; no network, no filesystem, no state):

- `echoProviderDescriptor`: id `echo.echo-provider`, name `Echo (reference provider)`,
  version `1.0.0`, contractVersion `1.1.0`, capabilities `chat.completion@1.0.0`,
  `tools@1.0.0` (optional), `streaming@1.0.0` (optional).
- `createEchoProviderFactory(): ProviderFactory` returning a fresh stateless adapter per
  `create()`:
  - `invoke`: echoes the last `user` message text (string content or concatenated text parts,
    `""` when none), `finishReason: "stop"`, deterministic usage based on character counts
    (input = output = echoed length, total = 2x) and a copy of the request `ModelRef`.
  - `stream`: yields `start` (with the request model), one `delta` per word preserving
    trailing whitespace so deltas concatenate back to the content, then `done` with the same
    response object as `invoke`.
  - `listModels`: two entries — `echo-small` (8192/1024) and `echo-large` (32768/4096),
    both `toolCalling: false`, `streaming: true`, with display names.
  - `healthCheck`: `healthy` with an ISO `checkedAt`; `dispose`: idempotent no-op.
- The descriptor passes `ProviderRegistry` validation and the provider-domain contract gate
  (`1.1.0` is registered as supported) without registry changes.

### 3. Kernel composition event wiring

`NexusKernel` builds its owned `ProviderRuntime` without `events` and `kernel.ts` is out of
this change's scope. Constructing and registering a second, event-wired `ProviderRuntime` under
`nexus.core.providerRuntime` was rejected because it would (a) break
`getProviderRuntime(kernel) === kernel.providerRuntime` (asserted by existing Wave 02-C tests),
(b) leave adapters created through the service undisposed by `kernel.stop()`, and (c) require a
disposal hook or a new module row that existing composition tests forbid.

Instead:

- `ProviderRuntime.attachEvents(events)` replaces the publisher on the existing runtime.
- `packages/core/src/session-composition.ts` adds `CompositionOptions.providerEvents?: boolean`
  (default `true`) and an internal `wireProviderEvents(kernel, enabled?)` (not exported) that
  attaches `kernel.events` to `kernel.providerRuntime` in place. `providerEvents: false` skips
  wiring so no provider events are emitted. No new import is added to session-composition.ts
  (it keeps only the type-only `./kernel.js` import, satisfying the Wave 02-D dependency pin).
- `registerSessionComposition(kernel, options)` calls `wireProviderEvents(kernel,
  options.providerEvents)` before its session-option checks, so provider events are wired
  independently of session wiring.
- `composition.ts` passes `providerEvents` through to `registerSessionComposition`. This is a
  minimal two-line thread-through (the option type already lived in `session-composition.ts`);
  `kernel.ts`, `getProviderRuntime` and service identity are untouched.

### 4. Additive only

No contract shape/version, event name, package, runtime dependency, kernel API or existing export
changes. `composition.ts` only threads the new optional `providerEvents` flag into the existing
`registerSessionComposition` call. All existing core/cli/root tests remain green.

## Consequences

- Consumers can configure a default provider, parse route strings, aggregate routes and refresh
  all created adapters while collecting per-provider failures.
- The echo provider is a deterministic fixture and template for vendor adapters, fully usable
  through real `ProviderRegistry` + `ProviderRuntime`.
- `createKernelComposition()` emits `nexus.provider.request.started/completed/failed` on the
  real kernel-owned runtime by default; `providerEvents: false` restores silent behavior.
- Direct `new NexusKernel()` (not via `createKernelComposition`) still constructs its runtime
  without events because `kernel.ts` was out of scope; callers can wire it with
  `kernel.providerRuntime.attachEvents(kernel.events)` or by using the composition root. A
  future change may accept an events publisher in the `NexusKernel` constructor directly.
- `refreshAllModels` keeps only the latest sweep's errors in memory; callers needing history
  should read `refreshErrors()` after each sweep or consume diagnostics.
