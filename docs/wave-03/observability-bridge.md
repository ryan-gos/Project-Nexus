# Wave 03 — Observability Bridge

**Owner:** F3 (Observability Bridge Engineer)
**Module:** `packages/core/src/observability-bridge.ts` (new, re-exported from `@nexus/core`)
**ADR:** [ADR-029](../architecture/adr/ADR-029-observability-bridge.md)
**Tests:** `packages/core/test/observability-bridge.test.ts`

## What it does

`ObservabilityBridge` subscribes to runtime domain events on the kernel `EventBus` and maps each
event to:

1. one structured info log record (`logger.info`) with redacted, bounded payload summary and
   correlation/linkage fields;
2. metrics counters/timings for provider, agent and session events;
3. error diagnostics for failures (`*.failed` or serialized `error` payloads).

All sinks are optional and independently fault-isolated.

## API

```ts
import { createObservabilityBridge, createKernelObservabilityBridge, ObservabilityBridge, EventBus } from "@nexus/core";

const bridge = createObservabilityBridge({
  events: bus,                 // must expose on(pattern, handler) — the EventBus subscriber API
  metrics,                     // optional MetricsRecorder (increment/observe)
  diagnostics,                 // optional DiagnosticSink (record)
  logger,                      // optional Logger (info)
  prefixes: ["nexus.provider.", "nexus.agent.", "nexus.session."], // default
  redact: ["prompt", "text", "content", "output", "apiKey", "authorization"], // default
});
const dispose = bridge.attach();   // idempotent; dispose detaches; double dispose safe; re-attach works
bridge.events();                   // subscribed patterns ([] while detached)
dispose();

// Kernel convenience: reads only public kernel.events / .metrics / .diagnostics / .logger
const kernelBridge = createKernelObservabilityBridge(kernel);
const stop = kernelBridge.attach();
stop();
```

`events` is typed `EventPublisher` for compatibility with existing options, but the bridge
validates and requires the `EventBus` subscriber method `on(pattern, handler): Unsubscribe`; an
`emit`-only object throws `ValidationError` (`NEXUS_VALIDATION`, `details.option = "events"`).

Exported constants: `DEFAULT_OBSERVABILITY_PREFIXES`, `DEFAULT_OBSERVABILITY_REDACT_KEYS`,
`OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH` (256). Exported types:
`ObservabilityBridgeOptions`, `KernelObservabilityTarget`, `KernelObservabilityBridgeOptions`;
exported class/helpers: `ObservabilityBridge`, `createObservabilityBridge`,
`createKernelObservabilityBridge`.

## Mapping

| Event | Log (info) | Metrics | Diagnostics |
| --- | --- | --- | --- |
| `nexus.provider.request.started` | yes | — | — |
| `nexus.provider.request.completed` | yes | `nexus.provider.requests` `{providerId, modelId, outcome}`; `nexus.provider.request.duration` observe `durationMs` | — |
| `nexus.provider.request.failed` | yes | `nexus.provider.requests` `{providerId, modelId, outcome:"error"}`; duration observe | `severity:"error"`, `code` from serialized `error.code` (`NEXUS_PROVIDER` fallback), serialized `error`, correlation + linkage in `context` |
| `nexus.agent.run.started` | yes | — | — |
| `nexus.agent.run.succeeded` | yes | `nexus.agent.runs` `{status:"succeeded"}` | — |
| `nexus.agent.run.failed` | yes | `nexus.agent.runs` `{status:"failed"}` | `severity:"error"`, `code:"NEXUS_AGENT"`, payload `message`/`category`, correlation + `agentRunId` |
| `nexus.agent.run.cancelled` | yes | `nexus.agent.runs` `{status:"cancelled"}` | — |
| `nexus.session.message.appended` | yes | `nexus.session.messages` `{sessionId}` | — |
| `nexus.session.checkpoint.saved` | yes | `nexus.session.checkpoints` `{sessionId}` | — |
| `nexus.session.resumed` | yes | `nexus.session.resumed` `{sessionId}` | — |
| `nexus.session.created` / `.archived` | yes | — | — |

Every log record has fields `{ eventType, correlationId, causationId, source, payloadSummary }`
plus `agentRunId` (payload `runId`) and `providerRequestId` (payload `requestId`) when present.

## Correlation

1. payload `correlationId`,
2. payload `runId`,
3. envelope `correlationId`,
4. `undefined`.

`causationId` is the envelope `causationId` (payload fallback). Diagnostics repeat the resolved
`correlationId`, `causationId`, `agentRunId` and `providerRequestId` in `context`.

## Redaction and bounds

Default redact keys: `prompt`, `text`, `content`, `output`, `apiKey`, `authorization` (matched
case-insensitively, ignoring `-` / `_`). Matching keys become `"[REDACTED]"` recursively. A
top-level string payload becomes `"[REDACTED]"`. `payloadSummary` is truncated to at most 256
characters. Raw payloads, prompts and message content never appear in log fields or diagnostic
contexts.

## Fault isolation

- Each sink call is wrapped independently; a throwing logger, metrics or diagnostics sink never
  escapes the handler and never blocks the other sinks.
- A sink failure attempts `metrics.increment("nexus.observability.sink_errors", 1, { sink })`,
  itself guarded against recursive failure.
- The handler has a last-resort catch and never uses `console`.

## Validation

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/core/test/observability-bridge.test.ts
npm run verify
npm run format
```

### Boundary pins (approved during integration)

The Wave 02-D / Wave 02-E root boundary suites now approve the Wave 03 additions: the
`packages/*/src` file set expects 47 files, the `packages/core/src/index.ts` re-export list
includes `stream-framing` and `observability-bridge`, the dependency graph is 47 files and
acyclic, and `docs/architecture/adr/README.md` lists ADR-027, ADR-028 and ADR-029.
