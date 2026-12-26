# ADR-014: Agent runtime contract foundation

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-A (Contract Infrastructure & Runtime Foundation)
- **Contract:** `agent` (additive extensions; 1.0.0 baseline members unchanged)

## Context

ADR-010 adopted the Wave 01 single-shot `AgentAdapter.run` contract and proposed additive Wave 02
shapes, but nothing runnable existed: there was no run state model, no run handle, no dedicated
`AgentError` over the reserved `NEXUS_AGENT` code, and no runtime that enforced cancellation or
timeouts. Agent adapters had to invent their own state names and error handling, and nothing
prevented an agent runtime from reaching into provider lifecycle code.

## Decision

1. **Add `AgentError`** (`packages/contracts/src/errors.ts`) extending `NexusError` with code
   `ErrorCodes.AGENT` (`NEXUS_AGENT`, already reserved). Failures are classified through
   `details.category`; no new error codes are introduced.
2. **Add additive agent contract members** (`packages/contracts/src/agent.ts`), without removing or
   renaming any Wave 01 member:
   - `AgentStates` / `AgentState` = `created | running | succeeded | failed | cancelled`;
     optional `AgentDescriptor.contractVersion?: SemVer`.
   - `ToolPermissions` / `ToolPermission` = `allow | deny | ask`, `AgentToolSpec`.
   - `AgentTaskInput` (`task`, optional `variables`, `tools`, `metadata`) and
     `AgentTaskOutput` (`output`, `finishReason`, optional `usage`, `metadata`).
   - `AgentExecutionContext` (`runId`, `agentId`, optional `sessionId`, `signal`, `services`,
     `metadata`) — `sessionId` stays a primitive id.
   - `AgentRunHandle` (`runId`, `state()`, `cancel(reason?)`, `result()`).
   - Reserved event names `AgentEventTypes` = `nexus.agent.run.started | run.succeeded | run.failed |
     run.cancelled` (not emitted yet).
3. **Ship a minimal runnable skeleton** in `packages/core/src/agent-runtime.ts`, exported from
   `@nexus/core`:
   - `AgentStateTransitions`, `isAgentState`, `assertAgentTransition(from, to)`,
     `AgentStateMachine`. Allowed edges: `created -> running`, `created -> cancelled`,
     `running -> succeeded | failed | cancelled`; terminal states have no outgoing edges. Invalid or
     unknown states throw `AgentError` with `details { from, to, category: "invalid-transition" }`.
   - `AgentRunController` / `createAgentRun(adapter, request, options?)` implementing
     `AgentRunHandle` around `AgentAdapter.run`. The run starts in `created`; `result()` moves it
     to `running` and invokes the adapter once with `{ signal, timeoutMs }`. `cancel()` before
     start moves `created -> cancelled` immediately and never invokes the adapter; `cancel()` during
     a run aborts the internal signal and rejects `result()` with `AgentError` (`cancelled`);
     `timeoutMs` is enforced by the runtime timer (not the adapter) and maps to `cancelled` with
     category `timeout`; adapter throws/rejections and invalid `AgentResponse` values map to
     `failed` with category `agent-failed` (cause preserved). `cancel()` after a terminal state is
     a no-op and `result()` is stable across calls.
4. **Dependency rule:** the agent contract keeps only type-only imports (`logger`, `provider`,
   `version`) and the runtime imports only `@nexus/contracts`. The agent runtime does **not** manage
   provider lifecycle (no provider adapters, factories, registries or lifecycle types are imported);
   provider lifecycle stays with `ProviderRegistry` / a future provider runtime module.
5. **Versioning:** all additions are additive optional members or new exports. Bumping the domain
   version in `ContractRegistry` / `DefaultCompatibilityMatrix` and any contract-version gate is
   tracked separately (A1) and is intentionally not part of this change.

## Consequences

- Existing `AgentAdapter`/`AgentFactory` implementations compile unchanged; a descriptor without
  `contractVersion` stays valid.
- Callers can observe and cancel runs through `AgentRunHandle` with one consistent state machine and
  a single `AgentError` shape (`details.category`).
- Timeout and cancellation semantics are owned by the runtime, not by each adapter.
- Tool execution/policies, streaming, `AgentRegistry` and event emission remain future work; the
  contract names are in place but no events are emitted yet.
- Review detail and gap evidence: `docs/architecture/reviews/agent-contract-review.md`,
  `docs/architecture/reviews/agent-session-runtime-foundation.md`.
