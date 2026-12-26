# ADR-022: Runtime Domain Events and Agent↔Session Hand-off Bridge

- Status: Accepted
- Date: 2026-12-26
- Wave: 02-D (Platform Core)
- Owners: D2 (Runtime Events & Agent↔Session Hand-off)

## Context

Wave 02-A reserved event name constants in `@nexus/contracts`:

- `ProviderEventTypes` did not exist; provider request names were pre-approved for Wave 02-D:
  `nexus.provider.request.started`, `nexus.provider.request.completed`, `nexus.provider.request.failed`.
- `SessionEventTypes` reserved `nexus.session.created`, `nexus.session.archived`,
  `nexus.session.message.appended`, `nexus.session.checkpoint.saved`, `nexus.session.resumed`.
- `AgentEventTypes` reserved `nexus.agent.run.started`, `nexus.agent.run.succeeded`,
  `nexus.agent.run.failed`, `nexus.agent.run.cancelled`.

Until Wave 02-D those names were never emitted and `AgentRuntimeOptions.events` was accepted and
held without use. There was also no supported way to hand an agent run off to a `SessionStore`
(message append with rail correlation, checkpoint, resume, archive) without core code depending on
a concrete store implementation.

## Decision

### 1. Additive contract additions

`packages/contracts/src/provider.ts`:

- `ProviderEventTypes` const object with `RequestStarted`, `RequestCompleted`, `RequestFailed`,
  plus `ProviderEventType` union, `ProviderRequestMethod` (`"invoke" | "stream"`),
  `ProviderRequestOutcome` (`"success" | "error"`), and payload interfaces
  `ProviderRequestEventBase`, `ProviderRequestStartedEventPayload`,
  `ProviderRequestCompletedEventPayload`, `ProviderRequestFailedEventPayload`, and the union
  `ProviderRequestEventPayload`. Failed payloads reuse `SerializedNexusError` from
  `./errors.js` (type-only import; `provider.ts` still never imports agent/session).

`packages/contracts/src/session.ts` (remains import-free):

- `SessionCreatedEventPayload`, `SessionArchivedEventPayload`,
  `SessionMessageAppendedEventPayload`, `SessionCheckpointSavedEventPayload`,
  `SessionResumedEventPayload`, and the union `SessionEventPayload`.

`packages/contracts/src/agent.ts` (imports remain type-only logger/provider/version):

- `AgentRunEventBase`, `AgentRunStartedEventPayload`, `AgentRunSucceededEventPayload`,
  `AgentRunFailedEventPayload`, `AgentRunCancelledEventPayload`, and the union
  `AgentRunEventPayload`. Because `agent.ts` may not import `errors.ts`, failed/cancelled
  payloads carry `category` and `message` strings rather than a `SerializedNexusError`.

No existing contract member, event name, error code or category changed.

### 2. Provider request events

`ProviderRuntimeOptions` accepts an optional `events?: EventPublisher` (structural, compatible
with `kernel.events` / `EventBus`). `ProviderRuntime.invoke()` and `ProviderRuntime.stream()`
emit, after the runtime dispatch rules pass and before adapter dispatch:

1. `nexus.provider.request.started` — `{ providerId, modelId, requestId, method, startedAt, correlationId?, runId? }`
2. exactly one terminal event:
   - `nexus.provider.request.completed` — adds `{ durationMs, outcome: "success" }`
   - `nexus.provider.request.failed` — adds `{ durationMs, outcome: "error", category?, error: SerializedNexusError }`

`requestId` is generated once per dispatch (`createId("req")`) and shared by the started and
terminal payloads. Pre-dispatch rejections (validation, missing adapter, capability/model rules)
throw before any event, preserving existing error/metrics behavior. A stream that is abandoned by
its consumer before completion emits no terminal event. When `events` is omitted, no events are
emitted and existing behavior, errors and metrics are unchanged.

### 3. Agent run events

`AgentRuntime` now uses its already-accepted `events?: EventPublisher`:

- `nexus.agent.run.started` is emitted when `handle.result()` actually begins the run (the run
  enters `running`). A run cancelled before start, or whose external signal is already aborted,
  never began and therefore emits only `nexus.agent.run.cancelled`.
- Exactly one terminal event is emitted per `result()` lifetime:
  - `nexus.agent.run.succeeded` — `{ outcome: "succeeded", durationMs, finishReason }`
  - `nexus.agent.run.failed` — `{ outcome: "failed", durationMs, category, message }`
  - `nexus.agent.run.cancelled` — `{ outcome: "cancelled", durationMs, category: "cancelled" | "timeout", reason?, message }`
- All payloads carry `runId`, `agentId`, `sessionId?`, `startedAt`, `correlationId?`.
- Duplicate/concurrent `result()` calls share one promise, so duplicate terminal events are
  prevented by construction.
- Cancel, timeout, metadata propagation (`{ ...task.metadata, ...options.context?.metadata }`),
  per-run adapter disposal and error categories are unchanged (ADR-020).

**Agent→Provider correlation decision.** `AgentRequest.options` is left byte-for-byte unchanged
(existing tests assert its exact shape), so AgentRuntime does **not** inject `correlationId` into
`AgentRequest.options` or `options.metadata`. Adapters receive the canonical run id on
`AgentRunOptions.context.runId` and, when they call a provider through `AgentProviderPort`, can
set `ProviderInvokeOptions.metadata.correlationId` / `.runId` themselves; `ProviderRuntime`
then emits correlated provider events. Caller-supplied `metadata.correlationId` is already
mirrored on `AgentRequest.options.metadata` by Wave 02-C.

### 4. Correlation and runId propagation rules

- Provider: `correlationId` and `runId` are read from `ProviderInvokeOptions.metadata` when they
  are non-empty strings. The event envelope `correlationId` option is set to
  `metadata.correlationId` when present. Absent keys are omitted from the payload.
- Agent: `correlationId` is read from the merged run metadata (`metadata.correlationId`) when it
  is a non-empty string; the envelope `correlationId` is that value, falling back to `runId`.
  `runId` is always present in the payload.
- Session: `beginRun` copies `runId` onto the message and uses `input.correlationId ?? runId` as
  the message `correlationId`; the `message.appended` envelope `correlationId` uses the stored
  message correlation.

### 5. Best-effort emission

Every emission path wraps `events.emit` in a guarded async call that swallows rejections. The
`EventBus` already isolates throwing handlers; the guard also protects against custom
`EventPublisher` implementations that throw or reject. Publisher failures never change provider,
agent or session store outcomes, errors or disposal.

### 6. AgentSessionBridge

New `packages/core/src/agent-session-bridge.ts`, exported from `@nexus/core`:

```ts
class AgentSessionBridge {
  constructor(options: { store: SessionStore; events?: EventPublisher; now?: () => string });
  beginRun(sessionId, input: { runId; content; correlationId?; role?; metadata?; causationId?; eventId? }): Promise<SessionMessage>;
  checkpoint(sessionId, state, metadata?): Promise<SessionCheckpoint>;
  resume(sessionId, options?: ResumeOptions): Promise<ResumeResult>;
  archive(sessionId): Promise<SessionDescriptor>;
  restore(sessionId): Promise<SessionDescriptor>;
}
```

- Depends on the `SessionStore` contract only — never on `InMemorySessionStore` or
  `SqliteSessionStore` at runtime.
- `beginRun` appends a message (default role `user`) with `runId` and `correlationId` and emits
  `nexus.session.message.appended`.
- `checkpoint` computes the cursor as the greatest stored message sequence (0 for an empty
  session), generates `ckpt_` ids, saves through `store.saveCheckpoint` and emits
  `nexus.session.checkpoint.saved`.
- `resume` delegates to `store.resume` and emits `nexus.session.resumed` with the returned
  cursor/window size.
- `archive` / `restore` are detected structurally on the store. `archive` emits
  `nexus.session.archived`. `SessionEventTypes` reserves no "restored" name, so `restore`
  emits nothing.
- Optional store capabilities (`saveCheckpoint`, `resume`, `archive`, `restore`) that a store
  lacks reject with `SessionError` category `invalid-options` and an operation-specific message.
  Store errors propagate unchanged as `SessionError`.
- `nexus.session.created` remains reserved and is not emitted by this bridge (session creation
  stays with the `SessionStore`/session runtime owner).

### 7. Why events do not create reverse dependencies

Event names and payload types live in `@nexus/contracts` (the lowest layer). Runtimes publish
through the structural `EventPublisher` interface, which is already a contracts type, and
`AgentSessionBridge` uses only `SessionStore`/`EventPublisher` from `@nexus/contracts`.
Consequently:

- `provider-runtime.ts` still imports only `@nexus/contracts` and `node:perf_hooks`.
- `agent-runtime.ts` still imports only `@nexus/contracts` (no provider/session/kernel import).
- `agent-session-bridge.ts` imports only `@nexus/contracts`.
- `SessionStore` does not import events back into stores; the bridge composes them one way.
- The package graph remains acyclic and directed `contracts <- infrastructure <- core <- cli`.

## Consequences

- Positive: observers can subscribe to provider/agent/session activity through the existing
  `EventBus`; correlation ids link provider → agent → session without new packages or deps.
- Negative: the exact-export-pin root boundary suites from Waves 02-B/02-C
  (`tests/wave-02b-boundaries.test.ts`, `tests/wave-02c-boundaries.test.ts`) enumerate the
  approved export set for `contracts/{provider,agent,session}.ts` and do not yet include the
  Wave 02-D additive exports. Those pins are owned by the QA/conductor test surface and must be
  refreshed for Wave 02-D; D2 does not edit root tests.
- Neutral: no contract version bump, no new package, no runtime dependency.

## Alternatives considered

- Emitting events from a decorator/plugin around runtimes: rejected because it would require core
  to reach into kernel lifecycle and would not cover direct `ProviderRuntime` usage.
- Emitting provider events inside `invokeProvider`/`collectProviderStream`: rejected because
  those helpers accept no runtime options and pre-date `ProviderRuntime`; keeping emission in
  `ProviderRuntime` preserves helper behavior.
- Having `AgentSessionBridge` depend on `InMemorySessionStore`: rejected as a layering and
  testability violation.
