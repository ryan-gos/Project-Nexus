# ADR-026: Agent Run Orchestration

- Status: Accepted
- Date: 2026-12-26
- Wave: 02-E (Platform Core → product surface)
- Owners: E3 (Agent Run Orchestration)

## Context

Wave 02-D shipped the runtime domain events and the `AgentSessionBridge`, but callers still had to
coordinate `AgentRuntime.run` (start handle / result / cancel / timeout), session message
recording (`beginRun`), checkpoints (`checkpoint`) and event correlation by hand. Every caller
would otherwise repeat the same loop, and subtle ordering mistakes (recording a message after the
run started, double-emitting session events, masking the run error with a store failure) would
surface in each integration.

## Decision

Add one additive orchestrator in `@nexus/core`: `AgentRunner`
(`packages/core/src/agent-runner.ts`, re-exported from `packages/core/src/index.ts`). It
composes existing public pieces only (`AgentRuntime`, `AgentSessionBridge`, optional
`AgentProviderPort`, optional `EventPublisher`/`Logger`) and introduces no new contract types,
event names, packages, runtime dependencies or version bumps.

### API

```ts
new AgentRunner({
  runtime,            // required AgentRuntime (validated)
  sessions?,          // optional AgentSessionBridge
  provider?,          // optional AgentProviderPort (forwarded, never owned)
  events?,            // accepted for parity; AgentRunner emits nothing of its own
  logger?,            // injected Logger; warnings only (best-effort recording)
  checkpointEvery?,   // positive integer, default 1
})

runner.run(agentId, {
  sessionId?, task, variables?, tools?, metadata?,
}, {
  signal?, timeoutMs?, checkpointState?: (step: number) => Record<string, unknown>,
}): Promise<AgentRunResult>

interface AgentRunResult {
  runId: string;
  agentId: string;
  sessionId?: string;
  output: string;
  finishReason: FinishReason;
  usage?: TokenUsage;
  status: "succeeded" | "failed" | "cancelled";
  error?: SerializedNexusError;
  checkpointIds: string[];
}
```

Construction validates the dependency shapes and throws `ValidationError` with a clear message
(missing/invalid `runtime`, malformed `sessions`/`provider`/`events`, non-positive or
non-integer `checkpointEvery`). `run` rejects a blank `agentId` with `ValidationError`.

### Run loop

1. Call `runtime.run(agentId, { task, variables?, tools?, metadata? }, { sessionId?, signal?,
   timeoutMs?, context: { metadata? } })` and obtain the run handle. `AgentRuntime.run` does not
   start the adapter until `handle.result()`, so the canonical `runId` is already known when the
   session hand-off happens, while the run has not begun.
2. Correlation id: `metadata.correlationId` when it is a non-empty string, otherwise `runId`
   (matches the agent runtime's own correlation rule).
3. If a bridge is configured and `sessionId` is given:
   - `sessions.beginRun(sessionId, { runId, correlationId, content: task, role: "user" })`
     (the bridge emits `nexus.session.message.appended`; the runner emits nothing itself);
   - save the start checkpoint (step 0).
4. Await `handle.result()`.
5. On success: append the agent output as an `assistant` message, save the end checkpoint
   (step 1, status `succeeded`) and return `AgentRunResult` (`status: "succeeded"`).
6. On failure: record the terminal system message and end checkpoint (status `failed` or
   `cancelled`), then rethrow the original error unchanged.
7. Errors raised by `runtime.run` before a handle exists (invalid task/tools, unregistered
   agent, factory failure) propagate as-is; no session message or checkpoint is recorded because
   there is no `runId`.

`status`/error mapping:

| Outcome | AgentError `details.category` | Session message | End checkpoint status |
| --- | --- | --- | --- |
| success | — | `assistant`: raw `response.output` | `succeeded` |
| abort/cancel | `cancelled` | `system`: `Agent run cancelled: <message>` | `cancelled` |
| timeout | `timeout` | `system`: `Agent run cancelled (timeout): <message>` | `cancelled` |
| other failure | `agent-failed`, `tool-denied`, ... | `system`: `Agent run failed: <message>` | `failed` |

Terminal messages carry `metadata: { runId, status }` (plus `category` when present); assistant
messages carry `metadata: { finishReason }`. The system-message text is short and derived from the
error message only (no stack).

### Checkpoint semantics

Loop-free cadence over two potential checkpoints: step 0 (run start, status `running`,
`steps: 0`) and step 1 (after the run settles, final `status`, `steps: 1`). A checkpoint is saved
when `step % checkpointEvery === 0`; with the default `checkpointEvery: 1` both are saved, with a
larger value only the start checkpoint is saved. Default state is
`{ runId, agentId, status, steps }`, metadata is `{ runId }`; when `checkpointState` is supplied
the returned object is stored as the state instead. Checkpoints go through
`sessions.checkpoint(...)`, so the bridge emits `nexus.session.checkpoint.saved` exactly once per
saved checkpoint and the runner never double-emits. Checkpoints are only saved when a bridge and
`sessionId` are both present.

### Error isolation

Session recording (messages and checkpoints) is best-effort: any failure is caught and logged via
`logger?.warn("agent runner session message failed" | "agent runner session checkpoint failed", ...)`.
A store failure never masks the original run error on the failure path and never fails an otherwise
successful run; `checkpointIds` contains only checkpoints that were actually saved.

### Provider handling

`AgentRunner` never creates, owns or disposes provider adapters. When `provider` is supplied it is
forwarded through `context.services.provider` of `runtime.run` so adapters can reach it via
`AgentRunOptions.context.services.provider`. A provider configured on `AgentRuntime` itself takes
precedence (the runtime overwrites `services.provider`). An optional `dispose()` on the runner's
provider is never called.

### Events

The runner adds no new event names. Agent run events come from `AgentRuntime` and session events
from `AgentSessionBridge`; each is emitted exactly once per run because the runner calls each
component's public method exactly once. The `events` constructor option is accepted for API
parity and future runner-level events; it does not cause duplicate emission.

## Consequences

- Callers get one auditable loop with deterministic ordering (user message → start checkpoint →
  run started → terminal run event → outcome message → end checkpoint).
- Existing `AgentRuntime`, `AgentSessionBridge` and contract behaviour is unchanged; all existing
  tests remain green.
- `checkpointEvery > 1` only records the start checkpoint in this loop-free variant; finer
  intermediate progress checkpoints would require a step-aware adapter protocol (future work).
- `error` on `AgentRunResult` is reserved for a future non-throwing mode; failures currently
  reject with the original `NexusError`.

## Tests

`packages/core/test/agent-runner.test.ts` covers construction validation, the happy path with
message/checkpoint/event assertions, correlation override, `checkpointState`/`checkpointEvery`,
failure, cancel before/after start, timeout, no-session operation, store failures on both failure
and success paths, and provider passthrough/precedence.
