# Wave 02-E E3 — Agent Run Orchestration (`AgentRunner`)

Decision record: [ADR-026](../architecture/adr/ADR-026-agent-run-orchestration.md).
Status: implemented. Additive only: no new packages, no runtime dependencies, no version bumps,
no contract edits.

## Scope

| File | Change |
| --- | --- |
| `packages/core/src/agent-runner.ts` | NEW — `AgentRunner` and its option/result types |
| `packages/core/src/index.ts` | one added re-export line (`export * from "./agent-runner.js"`) |
| `packages/core/test/agent-runner.test.ts` | NEW — 16 focused tests |
| `docs/architecture/adr/ADR-026-agent-run-orchestration.md` | NEW |
| `docs/wave-02e/agent-runner.md` | NEW (this file) |

Unchanged: `packages/contracts`, `packages/infrastructure`, `agent-runtime.ts`,
`agent-session-bridge.ts`, `provider-runtime.ts`, `session-runtime.ts`, `kernel.ts`,
`composition.ts`, root tests, other docs.

## Public API (exported from `@nexus/core`)

```ts
new AgentRunner({
  runtime: AgentRuntime,
  sessions?: AgentSessionBridge,
  provider?: AgentProviderPort,
  events?: EventPublisher,
  logger?: Logger,
  checkpointEvery?: number,          // positive integer; default 1
})

runner.run(agentId, {
  sessionId?: string,
  task: string,
  variables?: Record<string, unknown>,
  tools?: readonly AgentToolSpec[],
  metadata?: Record<string, unknown>,
}, {
  signal?: AbortSignal,
  timeoutMs?: number,
  checkpointState?: (step: number) => Record<string, unknown>,
}): Promise<AgentRunResult>
```

Types: `AgentRunner`, `AgentRunnerOptions`, `AgentRunInput`, `AgentRunnerRunOptions`,
`AgentRunResult`, `AgentRunStatus`.

`AgentRunResult = { runId, agentId, sessionId?, output, finishReason, usage?, status:
"succeeded" | "failed" | "cancelled", error?: SerializedNexusError, checkpointIds: string[] }`.

## Validation

- Missing or malformed `runtime` (no `run()`) → `ValidationError` (`NEXUS_VALIDATION`).
- Malformed `sessions` / `provider` / `events` → `ValidationError`.
- `checkpointEvery` not a positive integer → `ValidationError`.
- Blank `agentId` at `run()` → `ValidationError`.

## Run loop and ordering

1. `runtime.run(agentId, taskInput, { sessionId?, signal?, timeoutMs?, context? })` → handle.
   `context.metadata` carries `input.metadata`; `context.services.provider` carries the
   runner's `provider` when set. The adapter is created here, but the run starts only on
   `handle.result()`.
2. `runId = handle.runId`; `correlationId = non-empty metadata.correlationId ?? runId`.
3. With bridge + `sessionId`: user message + start checkpoint.
4. `handle.result()`.
5. Success: assistant message + end checkpoint → `AgentRunResult`.
6. Failure: system message + end checkpoint → rethrow the original error.
7. Pre-handle errors from `runtime.run` (task/tool validation, unknown agent, factory failure)
   propagate with no session recording (no `runId`).

Event order in one successful session run (all from runtime/bridge, never the runner):

`nexus.session.message.appended` (user) → `nexus.session.checkpoint.saved` (start) →
`nexus.agent.run.started` → `nexus.agent.run.succeeded` →
`nexus.session.message.appended` (assistant) → `nexus.session.checkpoint.saved` (end).

Counts are exactly one of each agent event and one per message/checkpoint; the runner emits no
events of its own, so there are no duplicates. Event envelope `correlationId` is `correlationId`
for agent run events and `message.appended`; `checkpoint.saved` is emitted by the bridge without
an envelope `correlationId` (existing bridge behavior, unchanged).

## Message mapping

| Outcome | `AgentError.details.category` | Role | Content | Message metadata |
| --- | --- | --- | --- | --- |
| success | — | `assistant` | `response.output` | `{ finishReason }` |
| cancel | `cancelled` | `system` | `Agent run cancelled: <error.message>` | `{ runId, status: "cancelled", category }` |
| timeout | `timeout` | `system` | `Agent run cancelled (timeout): <error.message>` | `{ runId, status: "cancelled", category: "timeout" }` |
| other failure | `agent-failed`, `tool-denied`, ... | `system` | `Agent run failed: <error.message>` | `{ runId, status: "failed", category? }` |

All messages are written via `sessions.beginRun(sessionId, { runId, correlationId, content, role,
metadata? })`, so `runId` and `correlationId` are stored on each message and the bridge emits
`nexus.session.message.appended`.

## Checkpoint mapping

- Potential checkpoints: step 0 at run start (`status: "running"`, `steps: 0`), step 1 after the
  run settles (`status` = `succeeded` | `failed` | `cancelled`, `steps: 1`).
- Saved only when `step % checkpointEvery === 0` (default `checkpointEvery: 1` saves both; larger
  values save only step 0 in this loop-free variant).
- Saved only when a bridge and `sessionId` are present; via `sessions.checkpoint(sessionId,
  state, { runId })` (bridge emits `nexus.session.checkpoint.saved` once per save).
- Default state `{ runId, agentId, status, steps }`, metadata `{ runId }`; `checkpointState(step)`
  overrides the state object when provided.
- `AgentRunResult.checkpointIds` lists the saved checkpoint ids in order; on failure the promise
  rejects so no result is returned (checkpoints are still persisted).

## Error isolation

- Recording (messages/checkpoints) is best-effort: failures are caught and logged through the
  injected logger (`warn`, messages `agent runner session message failed` /
  `agent runner session checkpoint failed`).
- The original run error is rethrown unchanged (same `AgentError` instance, `cause` preserved).
- A store failure does not turn a successful run into a rejection; `checkpointIds` only contains
  checkpoints that were actually saved.

## Provider

`AgentRunner` forwards `provider` via `context.services.provider` in `runtime.run` options; it
never creates, owns or disposes provider adapters (an optional `dispose()` is never called). A
provider given to `AgentRuntime` itself wins over the runner's (runtime overwrites
`services.provider`).

## Test map (`packages/core/test/agent-runner.test.ts`)

| Group | Cases |
| --- | --- |
| construction validation | missing/invalid runtime; malformed sessions/provider/events; invalid `checkpointEvery`; blank agentId |
| happy path | user/assistant messages, 2 checkpoints with default state/metadata, result shape, event counts/order/correlation; `metadata.correlationId` override; `checkpointState` + `checkpointEvery: 2` |
| failure/cancel/timeout | adapter throw → `AgentError` `agent-failed` + cause, system message, failed checkpoint, run.failed once; cancel before start (no run.started); cancel after start; timeout → `timeout` category + system message + cancelled checkpoint |
| no sessions / store failures | no bridge → empty checkpointIds, only agent events; bridge without sessionId → no recording; failing store on failure path → original error preserved + warnings; failing store on success path → success result + warnings |
| provider | port reaches adapter via `context.services.provider`, never disposed; runtime provider precedence |

## Commands run

```
npm run build
npm run typecheck
node --disable-warning=ExperimentalWarning --test packages/core/test/agent-runner.test.ts
npm test
npm run verify
npm run format
```

## Known cross-workstream blocker (root test pinning)

`npm run verify` currently fails only in three assertions of
`tests/wave-02d-boundaries.test.ts`, which pins the exact `packages/*/src` file set
(baseline + the two Wave 02-D modules), the exact `packages/core/src/index.ts` re-export
list, and the total source-file count (42). Adding `packages/core/src/agent-runner.ts` and its
re-export line necessarily changes those three invariants, and this workstream is not allowed to
edit `tests/*`. Everything else in `npm run verify` passes: format check, lint, build,
typecheck, and all other tests (603/606 pass; the only 3 failures are those pinned assertions).
A Wave 02-E owner of the root boundary suites needs to add `agent-runner` to the approved
Wave 02-E file/export snapshot.
