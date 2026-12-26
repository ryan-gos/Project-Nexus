# Wave 02-D — Runtime Domain Events & Agent↔Session Hand-off

Status: implemented by D2 (Runtime Events & Agent↔Session Hand-off). Additive only; no new
packages, no runtime dependencies, no contract version bumps.

See ADR-022 (`docs/architecture/adr/ADR-022-runtime-domain-events-and-session-bridge.md`) for the
decision record.

## What shipped

### Contracts (append-only)

| File | Additions |
| --- | --- |
| `packages/contracts/src/provider.ts` | `ProviderEventTypes`, `ProviderEventType`, `ProviderRequestMethod`, `ProviderRequestOutcome`, `ProviderRequestEventBase`, `ProviderRequestStartedEventPayload`, `ProviderRequestCompletedEventPayload`, `ProviderRequestFailedEventPayload`, `ProviderRequestEventPayload` |
| `packages/contracts/src/session.ts` | `SessionCreatedEventPayload`, `SessionArchivedEventPayload`, `SessionMessageAppendedEventPayload`, `SessionCheckpointSavedEventPayload`, `SessionResumedEventPayload`, `SessionEventPayload` |
| `packages/contracts/src/agent.ts` | `AgentRunEventBase`, `AgentRunStartedEventPayload`, `AgentRunSucceededEventPayload`, `AgentRunFailedEventPayload`, `AgentRunCancelledEventPayload`, `AgentRunEventPayload` |

`provider.ts` adds a type-only import of `SerializedNexusError` from `./errors.js`.
`session.ts` stays import-free; `agent.ts` keeps its type-only logger/provider/version imports.

### Provider events (`ProviderRuntime`)

`ProviderRuntimeOptions.events?: EventPublisher` (structural, e.g. `kernel.events` / `EventBus`).

| Event | When | Payload |
| --- | --- | --- |
| `nexus.provider.request.started` | before adapter dispatch (invoke/stream) | `providerId, modelId, requestId, method, startedAt, correlationId?, runId?` |
| `nexus.provider.request.completed` | dispatch succeeded | started fields + `durationMs, outcome: "success"` |
| `nexus.provider.request.failed` | dispatch failed / timed out / cancelled / stream error | started fields + `durationMs, outcome: "error", category?, error: SerializedNexusError` |

- `requestId` comes from `createId("req")` and is shared by the started + terminal events.
- Pre-dispatch rejections (invalid request, missing adapter, capability/model rules) throw before
  any event; existing errors and metrics are untouched.
- A stream abandoned by its consumer before completion emits no terminal event.
- Omitting `events` is a no-op; behavior is unchanged.

### Agent events (`AgentRuntime`)

`AgentRuntimeOptions.events` is now consumed (it was previously accepted and held).

| Event | When | Payload |
| --- | --- | --- |
| `nexus.agent.run.started` | `handle.result()` begins the run (enters `running`) | `runId, agentId, sessionId?, startedAt, correlationId?` |
| `nexus.agent.run.succeeded` | adapter returned a valid response | started fields + `durationMs, outcome: "succeeded", finishReason` |
| `nexus.agent.run.failed` | adapter failure / invalid response | started fields + `durationMs, outcome: "failed", category, message` |
| `nexus.agent.run.cancelled` | cancel (before/during run) or timeout | started fields + `durationMs, outcome: "cancelled", category: "cancelled" \| "timeout", reason?, message` |

- Cancel-before-start (or an already-aborted external signal) emits only `cancelled` — the run
  never began.
- Exactly one terminal event per `result()` lifetime; duplicate/concurrent `result()` calls share
  one promise.
- Disposal, metadata propagation and cancellation semantics are unchanged (ADR-020).

### Agent→Provider correlation decision

`AgentRequest.options` is NOT modified (existing tests pin its exact shape). Adapters read the
canonical run id from `AgentRunOptions.context.runId`; when they call `AgentProviderPort` they can
set `ProviderInvokeOptions.metadata.correlationId` / `.runId`, which `ProviderRuntime` reads for
provider event payloads and envelope correlation. Caller-supplied `metadata.correlationId` is
already mirrored on `AgentRequest.options.metadata`.

### Correlation rules

- Provider: `metadata.correlationId` and `metadata.runId` (non-empty strings) from
  `ProviderInvokeOptions`; envelope `correlationId` = `metadata.correlationId`.
- Agent: `correlationId` from merged run metadata when non-empty; envelope `correlationId` =
  `metadata.correlationId ?? runId`.
- Session: `beginRun` writes `runId` and `correlationId = input.correlationId ?? runId` onto the
  stored message; `message.appended` envelope `correlationId` = stored message correlation.

### Best-effort emission

All three emitters await `events.emit` inside try/catch and swallow errors. Throwing `EventBus`
handlers are already isolated by `EventBus`; custom publishers that throw/reject are also
isolated and never change provider/agent/session outcomes, errors or disposal.

### AgentSessionBridge (`packages/core/src/agent-session-bridge.ts`, exported from `@nexus/core`)

```ts
new AgentSessionBridge({ store, events?, now? })
  .beginRun(sessionId, { runId, content, correlationId?, role?, metadata?, causationId?, eventId? })
  .checkpoint(sessionId, state, metadata?)
  .resume(sessionId, options?)
  .archive(sessionId)
  .restore(sessionId)
```

| Method | Store call | Event | Notes |
| --- | --- | --- | --- |
| `beginRun` | `appendMessage` | `nexus.session.message.appended` | default role `user`; `correlationId` defaults to `runId` |
| `checkpoint` | `saveCheckpoint` | `nexus.session.checkpoint.saved` | cursor = greatest stored message sequence (0 when empty); id `ckpt_...`; timestamp from `now` |
| `resume` | `resume` | `nexus.session.resumed` | payload carries `checkpointId?`, `fromSequence?`, `nextSequence`, `messageCount` |
| `archive` | optional `archive` | `nexus.session.archived` | detected structurally |
| `restore` | optional `restore` | none | no reserved "restored" event in `SessionEventTypes` |

- Depends only on the `SessionStore` contract + `EventPublisher` (never `InMemorySessionStore` /
  `SqliteSessionStore`).
- Missing optional store method rejects with `SessionError` category `invalid-options` and an
  operation-specific message.
- Store errors propagate unchanged as `SessionError`.
- `nexus.session.created` stays reserved; the bridge does not emit it.

## Tests

New suites:

- `packages/core/test/runtime-events.test.ts` — 18 tests: provider started→completed ordering,
  shared requestId, failed serialized error + category + duration, timeout category, no-metadata
  omission, no-events no-op, EventBus throwing handler + rejecting publisher isolation, stream
  started/completed once, stream error failure; agent started + exactly one terminal event for
  success/failure/cancel-during-run/cancel-before-start/timeout, duplicate `result()` suppression,
  metadata correlationId propagation, publisher failure isolation, no-events no-op, exact event
  names.
- `packages/core/test/agent-session-bridge.test.ts` — 11 tests: `beginRun` append + correlation +
  `message.appended`, assistant role/metadata/causation, empty runId + store error propagation,
  checkpoint cursor + `checkpoint.saved`, empty-session cursor 0, resume window + `resumed`,
  archive `archived` + restore no event, publisher/EventBus failure isolation, minimal
  `SessionStore` lacking optional methods throws `invalid-options`, constructor guard, event
  names.

Commands:

```
npm run build
node --disable-warning=ExperimentalWarning --test packages/core/test/runtime-events.test.ts packages/core/test/agent-session-bridge.test.ts
node --disable-warning=ExperimentalWarning --test packages/core/test/*.test.ts tests/wave-02*.test.ts
npm run verify
```

## Root boundary test impact

`npm run verify` runs all gates clean up to `npm test`: format:check passed (158 files), lint
passed (41 source files), build and typecheck passed. `npm test` reports 484 tests, 481 pass,
3 fail — all three are root tests owned by QA/conductor that pin pre-Wave-02-D behavior and were
NOT edited by D2:

1. `tests/wave-02b-agent-runtime.test.ts:879` — "passes the provider port through without
   calling it and emits no reserved run events" fails at line 916: `actual: 2, expected: 0`
   ("no agent run events are emitted yet"). Now that `AgentRuntimeOptions.events` is consumed,
   a run with `events` emits `run.started` + one terminal event; the Wave 02-B
   "not emitted yet" assertion is obsolete.
2. `tests/wave-02b-boundaries.test.ts:324` — pins `packages/contracts/src/provider.ts` to the
   Wave 02-A baseline + Wave 02-B additions (`[]`). Actual additions:
   `ProviderEventType`, `ProviderEventTypes`, `ProviderRequestCompletedEventPayload`,
   `ProviderRequestEventBase`, `ProviderRequestEventPayload`, `ProviderRequestFailedEventPayload`,
   `ProviderRequestMethod`, `ProviderRequestOutcome`, `ProviderRequestStartedEventPayload`.
3. `tests/wave-02c-boundaries.test.ts:516` — pins every 02-B baseline file's exact export set.
   It first trips on `packages/contracts/src/agent.ts` additions:
   `AgentRunCancelledEventPayload`, `AgentRunEventBase`, `AgentRunEventPayload`,
   `AgentRunFailedEventPayload`, `AgentRunStartedEventPayload`, `AgentRunSucceededEventPayload`.
   Once agent.ts is refreshed, the same test will also flag the six additive payload exports in
   `packages/contracts/src/session.ts` (`SessionCreatedEventPayload`,
   `SessionArchivedEventPayload`, `SessionMessageAppendedEventPayload`,
   `SessionCheckpointSavedEventPayload`, `SessionResumedEventPayload`, `SessionEventPayload`).

No baseline export was removed or renamed; `packages/core/src/{provider-runtime,agent-runtime}.ts`
keep their exact export sets (only existing options interfaces gained fields), and the new
`packages/core/src/agent-session-bridge.ts` is an additive module re-exported from
`@nexus/core`.
