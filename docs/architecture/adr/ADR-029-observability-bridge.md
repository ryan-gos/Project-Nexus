# ADR-029: Observability Bridge (runtime events to logs, metrics and diagnostics)

- Status: Accepted
- Date: 2026-12-26
- Wave: 03 (Platform Core)
- Owner: F3 (Observability Bridge Engineer)

## Context

Wave 02-D (ADR-022) emits runtime domain events on the kernel `EventBus`:

- `nexus.provider.request.started` / `.completed` / `.failed` (ADR-022, ADR-024)
- `nexus.agent.run.started` / `.succeeded` / `.failed` / `.cancelled` (ADR-022)
- `nexus.session.created` / `.archived` / `.message.appended` / `.checkpoint.saved` / `.resumed` (ADR-022)

Those events carried correlation ids (`correlationId`, `runId`, `requestId`) but nothing translated
them into the three observability surfaces already owned by the kernel: structured logs
(`Logger`), metrics (`MetricsRecorder`) and diagnostics (`DiagnosticSink`). Operators had to
subscribe manually and re-implement mapping, redaction, correlation precedence and fault
isolation in every consumer.

## Decision

Add one additive core module, `packages/core/src/observability-bridge.ts`, re-exported from
`@nexus/core` with a single `export * from "./observability-bridge.js";` line. No new package,
no new contract, no version bump and no runtime dependency (imports only `@nexus/contracts`).

### 1. Public API

```ts
interface ObservabilityBridgeOptions {
  events: EventPublisher;          // must also expose on(pattern, handler): Unsubscribe
  metrics?: MetricsRecorder;
  diagnostics?: DiagnosticSink;
  logger?: Logger;
  prefixes?: readonly string[];    // default DEFAULT_OBSERVABILITY_PREFIXES
  redact?: readonly string[];      // default DEFAULT_OBSERVABILITY_REDACT_KEYS
}

class ObservabilityBridge {
  constructor(options: ObservabilityBridgeOptions);
  attach(): () => void;            // idempotent dispose; double dispose safe; re-attach works
  events(): string[];              // currently subscribed patterns ([] when detached)
}

function createObservabilityBridge(options: ObservabilityBridgeOptions): ObservabilityBridge;
function createKernelObservabilityBridge(
  kernel: KernelObservabilityTarget,             // public events/metrics/diagnostics/logger fields
  options?: Pick<ObservabilityBridgeOptions, "prefixes" | "redact">,
): ObservabilityBridge;
```

Exported constants: `DEFAULT_OBSERVABILITY_PREFIXES = ["nexus.provider.", "nexus.agent.",
"nexus.session."]`, `DEFAULT_OBSERVABILITY_REDACT_KEYS = ["prompt", "text", "content", "output",
"apiKey", "authorization"]`, `OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH = 256`.

**Subscriber requirement.** `EventPublisher` from `@nexus/contracts` only exposes `emit`, so the
bridge requires the `EventBus` / `NexusEventBus` subscriber method
`on(pattern, handler): Unsubscribe` on `options.events`. The `EventBus` implements it directly; an
object that only has `emit` is rejected at construction with `ValidationError`
(`NEXUS_VALIDATION`, `details.option = "events"`). The same validation style rejects malformed
`metrics` (needs `increment`/`observe`), `diagnostics` (needs `record`), `logger` (needs `info`)
and non-string / empty `prefixes` or `redact` entries.

Each prefix is expanded to a pattern: `nexus.provider.` -> `nexus.provider.**`, `nexus.provider`
-> `nexus.provider.**`; a prefix already ending in `*` is kept as-is. Duplicate patterns are
deduplicated. `attach()` subscribes once and returns a dispose function; calling `attach()` while
attached returns the same dispose function without adding duplicate listeners. Disposing
removes every subscription through the `Unsubscribe` returned by `on`, and repeated dispose is a
no-op. Re-attaching after dispose creates fresh subscriptions.

`createKernelObservabilityBridge(kernel, options?)` reads only the public `NexusKernel` fields
`events`, `metrics`, `diagnostics` and `logger` (structural `KernelObservabilityTarget`); it does
not touch services, module state or private fields.

### 2. Mapping table

Every subscribed event produces exactly one info-level log record via
`logger.info("runtime event", fields)` with
`{ eventType, correlationId, causationId, source, payloadSummary }` plus `agentRunId` when the
payload carries `runId` and `providerRequestId` when the payload carries `requestId`.

| Event | Log (info) | Metrics | Diagnostics |
| --- | --- | --- | --- |
| `nexus.provider.request.started` | yes | — | — |
| `nexus.provider.request.completed` | yes | `nexus.provider.requests` +1 `{providerId, modelId, outcome}`; `nexus.provider.request.duration` observe `durationMs` (same labels) | — |
| `nexus.provider.request.failed` | yes | `nexus.provider.requests` +1 `{providerId, modelId, outcome:"error"}`; `nexus.provider.request.duration` observe `durationMs` | `severity:"error"`, `code` from serialized `error.code` (`NEXUS_PROVIDER` fallback), `message` from `error.message`, serialized `error`, context with correlation + linkage + `category` |
| `nexus.agent.run.started` | yes | — | — |
| `nexus.agent.run.succeeded` | yes | `nexus.agent.runs` +1 `{status:"succeeded"}` | — |
| `nexus.agent.run.failed` | yes | `nexus.agent.runs` +1 `{status:"failed"}` | `severity:"error"`, `code:"NEXUS_AGENT"`, `message` from payload `message`, context with correlation + `agentRunId` + `category` |
| `nexus.agent.run.cancelled` | yes | `nexus.agent.runs` +1 `{status:"cancelled"}` | — (cancellation is not a failure) |
| `nexus.session.message.appended` | yes | `nexus.session.messages` +1 `{sessionId}` | — |
| `nexus.session.checkpoint.saved` | yes | `nexus.session.checkpoints` +1 `{sessionId}` | — |
| `nexus.session.resumed` | yes | `nexus.session.resumed` +1 `{sessionId}` | — |
| `nexus.session.created` / `.archived` | yes | — | — |
| any event with `type` ending `.failed` or a serialized `error` payload | yes | per family above | `severity:"error"`, code derived from error code or event family, message from error/message, context with `eventType`, `eventId`, `source`, `correlationId`, `causationId`, linkage ids and `category` |

Notes:

- `durationMs` must be a finite number for `nexus.provider.request.duration` to be observed.
- Session counters include `{ sessionId }` only when the payload has a non-empty `sessionId`.
- `nexus.session.resumed` uses the additive counter `nexus.session.resumed` (the reserved
  session counters named in the Wave 03 brief are `nexus.session.messages` and
  `nexus.session.checkpoints`).
- Diagnostics use `moduleId: "nexus.observability"`. The provider failure diagnostic forwards
  the payload's `SerializedNexusError` as `error`; agent failures carry no serialized error, so
  they pass `message`/`category` in the payload instead.

### 3. Correlation precedence and linkage

`correlationId` on log fields and diagnostics resolves as:

1. payload `correlationId` (non-empty string),
2. payload `runId` (non-empty string),
3. envelope `correlationId` (non-empty string),
4. otherwise `undefined`.

`causationId` comes from envelope `causationId` (payload `causationId` as fallback). Linkage
fields are surfaced independently of the resolved correlation: `agentRunId` from payload
`runId`, `providerRequestId` from payload `requestId`, so a provider event emitted inside an
agent run shows both the correlation and the `runId`/`requestId` pair.

### 4. Redaction and bounded summary

`payloadSummary` is `JSON.stringify` of a deep-redacted copy of the payload, truncated to at most
`256` characters (long values end with `...`). Redaction matches keys by their normalized form
(lower-cased, `-`/`_` removed), so `apiKey`, `api-key` and `API_KEY` all match `apikey`. Values
for matching keys become `"[REDACTED]"`; arrays and nested objects are walked; circular references
become `"[Circular]"`; a top-level string payload is replaced by `"[REDACTED]"` entirely. The raw
payload is never attached to a log record or diagnostic context.

### 5. Fault isolation

Each sink call (logger, each metric call, diagnostics) runs inside its own try/catch. A throwing
sink never propagates out of the event handler (which also has a last-resort catch) and never
prevents the other sinks from running. On a sink failure the bridge attempts
`metrics.increment("nexus.observability.sink_errors", 1, { sink })`; that call is itself wrapped
and guarded by a re-entrancy flag so a failing metrics sink cannot recurse or escape. The module
never uses `console`.

### 6. Relationship to existing runtime metrics/diagnostics

`ProviderRuntime` continues to emit its own `nexus.provider.invoke.duration` /
`nexus.provider.stream.duration` metrics and diagnostic records on failure. The bridge is
additive: when attached to the same kernel it adds context-derived `nexus.provider.requests` /
`nexus.provider.request.duration` metrics and event-level diagnostics. No existing emitter,
event, metric name or diagnostic path changed.

## Consequences

- Positive: one attachable bridge turns runtime events into correlated logs, metrics and
  diagnostics without changing event producers, contracts or the kernel API; correlation and
  redaction rules live in one tested place.
- Negative / follow-ups (owned by root test surface, not edited by Wave 03 F3): the root
  boundary suites pin the exact `packages/*/src` file set (44 files), the `@nexus/core` index
  re-export list, and the per-file export snapshot, so adding `observability-bridge.ts` and its
  index re-export trips those assertions
  (`tests/wave-02d-boundaries.test.ts`, `tests/wave-02e-boundaries.test.ts`). Those pins must be
  refreshed for Wave 03. The ADR index (`docs/architecture/adr/README.md`) is also outside the
  F3 write scope and needs an ADR-029 row added by the docs owner.
- Neutral: no package added, no runtime dependency added, no contract or version change.
