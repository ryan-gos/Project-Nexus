# Wave 04 — Provider Adapter Conformance Kit and Recorded-Fixture Provider (G2)

**Status:** Implemented
**Scope:** additive conformance kit in `@nexus/core`, recorded-fixture provider in `@nexus/cli`
**ADR:** [ADR-031](../architecture/adr/ADR-031-provider-conformance-and-fixtures.md)

## Delivered

| Area | Location |
| --- | --- |
| Conformance kit (`checkProviderAdapter`, report/option types, check ids) | `packages/core/src/provider-conformance.ts` |
| Public re-export | `packages/core/src/index.ts` (+1 line) |
| Recorded-fixture provider factory/descriptor | `packages/cli/src/providers/fixture-provider.ts` |
| Conformance kit tests | `packages/core/test/provider-conformance.test.ts` |
| Fixture provider end-to-end tests | `packages/cli/test/fixture-provider.test.ts` |

## New additive API surface

`@nexus/core` (`provider-conformance.ts`):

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
const ProviderConformanceCheckIds: readonly [
  "descriptor.shape",
  "capability.coherence",
  "invoke.contract",
  "stream.contract",
  "timeout.probe",
  "determinism",
];
function checkProviderAdapter(
  adapter: ProviderAdapter,
  options?: ProviderConformanceOptions,
): Promise<ConformanceReport>;
```

`@nexus/cli` source module `packages/cli/src/providers/fixture-provider.ts` (not re-exported from
`packages/cli/src/index.ts`):

```ts
interface ProviderFixtureMatch { modelId?: string; contains?: string }
interface ProviderFixtureResponse { match: ProviderFixtureMatch; response: ProviderResponse; stream?: ProviderStreamEvent[] }
interface ProviderFixture { models: ModelMetadata[]; responses: ProviderFixtureResponse[] }
const fixtureProviderDescriptor: ProviderDescriptor;
function createFixtureProviderFactory(fixture: ProviderFixture): ProviderFactory;
```

## Check catalogue

Checks always run and are always reported in this order. `report.ok` is true only when every
check passed. Each check is isolated in try/catch; failures are recorded as
`{ id, ok: false, detail }` and `checkProviderAdapter` never rejects.

| Check id | What it asserts |
| --- | --- |
| `descriptor.shape` | Descriptor object present; `id` matches `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`; non-empty `name`/`version`; SemVer `contractVersion`; `capabilities` array with objects, non-empty unique ids, SemVer versions, boolean `optional` when present. |
| `capability.coherence` | Implementing `invoke`/`stream` requires a `chat.completion` capability; `chat.completion` must not be optional; non-optional `streaming` requires `stream()`; optional declarations may omit the method. |
| `invoke.contract` | When `invoke` exists: string `content`, allowed `finishReason`, non-negative finite usage fields, well-formed `toolCalls` and `model`. Absent `invoke` passes with detail. |
| `stream.contract` | When `stream` exists: first frame `start`; ≥1 `delta` when content is non-empty; terminal `done` (or final `error` with valid shape); no frames after the terminal frame; `done.response` deep-equals the invoke response when invoke succeeded. Absent `stream` passes unless `expectStreaming` is true. |
| `timeout.probe` | When `probeTimeoutMs` or `invokeTimeoutMs` is set and `invoke` exists: invokes with `{ timeoutMs, signal }` and accepts completion within budget or a `ProviderError` category `timeout`; a non-settling adapter fails after budget + bounded grace without hanging. Skipped (ok) without a budget. |
| `determinism` | When `expectDeterministic` is true: two invokes with the same request are deep-equal. Skipped (ok) otherwise. |

`invokeTimeoutMs` defaults to 2000 ms and bounds invoke/stream/determinism work so a hanging
adapter cannot stall the kit.

## Fixture provider rules

- Descriptor id `fixture.fixture-provider`, contractVersion `1.1.0`, capabilities
  `chat.completion@1.0.0`, optional `streaming@1.0.0`.
- Fixture is deep-cloned at factory creation.
- Model must be listed in `fixture.models`; otherwise `ProviderError` category
  `invalid-request` with details `{ providerId, modelId, available }`.
- Matching: first entry in `responses` order where `match.modelId` (when given) equals the
  request model id and `match.contains` (when given) is a case-sensitive substring of the last
  user message text (string content or concatenated text parts; `""` when no user message).
  An empty match object matches any request. No match yields `ProviderError` category
  `provider-failed` with details `{ providerId, modelId, reason, messageCount }`.
- Invoke returns a deep copy of the matched response.
- Stream replays the matched entry's `stream` array (validated: non-empty, first `start`, last
  `done` or `error`, no earlier terminal frame) as deep copies; invalid recordings reject with
  `ProviderError` category `provider-failed`. Without a recorded stream, it synthesises
  `start` → whitespace-preserving `delta` chunks (all characters preserved) → `done` with a
  deep copy of the response.
- `listModels` returns deep copies of fixture models; `healthCheck` is `healthy` with ISO
  `checkedAt`; `dispose` is an idempotent no-op.

## Validation

- `npm run build`
- `node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts packages/cli/test/*.test.ts`
- `npm run verify`
- `npm run format`

## Boundary pins (deferred to conductor)

`packages/*/src` grows from 47 to 49 files (two new modules) and `packages/core/src/index.ts`
gains one re-export (18 → 19 lines). The root boundary suites pin these sets explicitly and
fail until updated; see the G2 report for the exact failing assertions.
