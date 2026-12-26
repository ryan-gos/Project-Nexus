# ADR-031: Provider adapter conformance kit and recorded-fixture provider

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 04 (G2 — Provider Adapter Conformance Engineer)
- **Contract:** none (no contract shape, event or version change)
- **Related:** [ADR-013](./ADR-013-provider-runtime-contract-foundation.md), [ADR-016](./ADR-016-provider-runtime-service.md), [ADR-024](./ADR-024-provider-routing-and-reference-adapter.md)

## Context

Wave 02-E shipped the reference `echo.echo-provider` adapter, but every future vendor
adapter still had to be checked by hand against the provider contract: descriptor shape,
capability/implementation coherence, `ProviderResponse` validity, streaming frame ordering
and termination, timeout behaviour and determinism. There was also no adapter that replayed
recorded responses, so integration tests and offline development could not exercise the real
`ProviderRegistry` + `ProviderRuntime` path with realistic payloads and no network access.

## Decision

1. **Conformance kit** in `packages/core/src/provider-conformance.ts`, exported from the
   `@nexus/core` public root (one added re-export line in `packages/core/src/index.ts`).
   It imports only `@nexus/contracts` and `node:util`, adds no package or runtime dependency
   and performs no I/O.

   ```ts
   interface ConformanceCheck { id: string; ok: boolean; detail?: string }
   interface ConformanceReport { ok: boolean; checks: ConformanceCheck[]; adapterId?: string }
   interface ProviderConformanceOptions {
     request?: ProviderRequest;
     invokeTimeoutMs?: number;
     probeTimeoutMs?: number;
     expectStreaming?: boolean;
     expectDeterministic?: boolean;
   }
   const ProviderConformanceCheckIds: readonly string[];
   function checkProviderAdapter(
     adapter: ProviderAdapter,
     options?: ProviderConformanceOptions,
   ): Promise<ConformanceReport>;
   ```

   Check catalogue (always reported in this order; `report.ok` is true only when every check
   passed; each check is isolated in try/catch and failures become `{ ok: false, detail }`,
   never a rejection):

   | Check id | Asserts |
   | --- | --- |
   | `descriptor.shape` | Descriptor is an object; `id` matches `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`; non-empty `name`/`version`; SemVer `contractVersion`; `capabilities` is an array of objects with non-empty unique ids, SemVer versions and boolean `optional` when present. |
   | `capability.coherence` | An adapter implementing `invoke`/`stream` declares `chat.completion`; `chat.completion` is never marked `optional`; a non-optional `streaming` declaration requires `stream()`; an `optional` declaration without the method is accepted. |
   | `invoke.contract` | When `invoke` exists: the response has string `content`, an allowed `finishReason`, non-negative finite usage fields when present, well-formed `toolCalls` and `model` refs. Absent `invoke` passes with detail `invoke not implemented (optional)`. |
   | `stream.contract` | When `stream` exists: first frame is `start`; at least one `delta` when expected content is non-empty; a `done` frame (or final `error` frame with valid `message`/`category`/`retryable` shape); no frames after the terminal frame; `done.response` deep-equals the invoke response when `invoke` succeeded. Absent `stream` passes unless `expectStreaming: true`. |
   | `timeout.probe` | When `probeTimeoutMs` (or `invokeTimeoutMs`) is set and `invoke` exists: invokes with `{ timeoutMs, signal }` and accepts completion within budget or a `ProviderError` category `timeout`; an adapter that never settles fails the check after budget + a bounded grace window without hanging. Skipped (ok) when no budget is given. |
   | `determinism` | When `expectDeterministic: true`: two invokes with the same request are deep-equal (`node:util` `isDeepStrictEqual`). Skipped (ok) otherwise. |

   All invoke/stream work is bounded by `invokeTimeoutMs` (default 2000 ms) so a hanging
   adapter cannot hang the kit.

2. **Recorded-fixture provider** in `packages/cli/src/providers/fixture-provider.ts`
   (composition root; imports only `@nexus/contracts`; no network, filesystem or clock-based
   response data):

   ```ts
   interface ProviderFixtureMatch { modelId?: string; contains?: string }
   interface ProviderFixtureResponse { match: ProviderFixtureMatch; response: ProviderResponse; stream?: ProviderStreamEvent[] }
   interface ProviderFixture { models: ModelMetadata[]; responses: ProviderFixtureResponse[] }
   const fixtureProviderDescriptor: ProviderDescriptor; // id fixture.fixture-provider, contractVersion 1.1.0
   function createFixtureProviderFactory(fixture: ProviderFixture): ProviderFactory;
   ```

   - Descriptor: id `fixture.fixture-provider`, contractVersion `1.1.0`, capabilities
     `chat.completion@1.0.0` and optional `streaming@1.0.0`.
   - Factory snapshots (deep-clones) the fixture at creation so later caller mutation does not
     leak into adapters.
   - **Matching:** the first entry in `responses` order whose constraints hold wins; a
     `modelId` constraint requires exact equality; a `contains` constraint requires a
     case-sensitive substring of the last user message text (string content or concatenated
     text parts, `""` when none); an empty match object matches anything. Models must be listed
     in `fixture.models`, else `ProviderError` category `invalid-request` with
     `available`. No matching entry yields `ProviderError` category `provider-failed` with
     `reason` and `messageCount`. Responses are returned as deep copies.
   - **Streaming:** when the matched entry has a `stream` array it is validated (non-empty,
     first event `start`, last event `done` or `error`, no terminal event before the last) and
     replayed as deep copies; invalid recordings reject with `ProviderError` category
     `provider-failed`. Without a recorded stream the adapter synthesises `start`,
     whitespace-preserving `delta` chunks of the response content and `done` carrying a deep
     copy of the response.
   - `listModels` returns deep copies of the fixture models; `healthCheck` is `healthy` with
     an ISO timestamp; `dispose` is an idempotent no-op.

3. **Additive only.** No existing file is edited except the single re-export line in
   `packages/core/src/index.ts`; no contract, event, package, dependency or version changes;
   existing tests stay green. The root boundary suites pin the exact `packages/*/src` file
   set (47 files), the core index re-export list (18 lines) and the 47-file graph; adding two
   source files and one re-export trips those pins and must be updated by the conductor (the
   wave-04 workstream does not edit `tests/*`).

## Consequences

- Vendor adapters get one reusable, zero-dependency conformance gate callable from tests and
  CI; failures point at a stable check id with a detail message.
- The fixture provider proves replay without network access through the real registry,
  runtime and routing surface, and doubles as a template for recorded-response testing.
- Boundary pins (file set, core index re-export list, graph size) fail until updated for the
  two new source files and one re-export line.
- The conformance kit validates a single adapter instance; registry/runtime preconditions
  (model catalog, capability dispatch, contract-version gate) remain covered by the existing
  runtime tests.
