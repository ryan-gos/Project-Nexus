# ADR-017: Agent runtime service, tool permissions and provider port

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 02-B (Provider Runtime + Agent Runtime Port)
- **Contract:** `agent` (additive; `agent@1.1.0` members unchanged)
- **Related:** [ADR-006](./ADR-006-adapter-abstractions.md), [ADR-010](./ADR-010-agent-runtime-contract-baseline.md), [ADR-014](./ADR-014-agent-runtime-contract-foundation.md), [ADR-013](./ADR-013-provider-runtime-contract-foundation.md)

## Context

Wave 02-A (ADR-014) shipped the agent run state machine, `AgentRunController` and
`createAgentRun`, but there was no `AgentRegistry` (factories were not discoverable), no runtime
enforcement of the `AgentToolSpec.permission` values (`allow | deny | ask`), and no agreed way for an
agent adapter to reach a provider without importing provider lifecycle code. Wave 02-B adds a
provider runtime port (owned by the provider workstream, B1). The agent runtime must build on that
port without depending on B1's concrete `ProviderRuntime` class and without owning provider
lifecycle.

## Decision

1. **Additive agent contract members** (`packages/contracts/src/agent.ts`, type-only import from
   `provider.ts`):
   - `AgentProviderPort` (structural): `invoke(request, options?): Promise<ProviderResponse>` and
     optional `stream(request, options?): AsyncIterable<ProviderStreamEvent>`. Direction is one-way
     **Agent -> Provider**; `provider.ts` never imports `agent.ts`.
   - `AgentToolDecision` = `"allowed" | "denied" | "needs-approval"` and `AgentToolPolicy`
     (`evaluate(spec: AgentToolSpec): AgentToolDecision`).
   - `AgentRunOptions` gains optional `context?: AgentExecutionContext` and
     `provider?: AgentProviderPort`. Adapters that predate these fields ignore them.
2. **`AgentRegistry`** in `packages/core/src/agent-runtime.ts` (exported from `@nexus/core`):
   - `AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/` validates factory agent ids
     (`ValidationError`); duplicates throw `ConflictError` unless `registerFactory(factory, { replace: true })`.
   - `unregister(agentId)`, `has`, `get`, `list` operate on factories only; the registry does not own
     created adapters and never disposes them.
   - `create(agentId, config?, context?)` wraps factory failures in `AgentError` category
     `agent-failed` (cause preserved), validates that the adapter descriptor id equals the registered
     agent id, and gates an optional `descriptor.contractVersion` through
     `assertDomainContractCompatible("agent", version)` (`ContractError` on mismatch). Descriptors
     without `contractVersion` remain valid (1.0.0 compatible). A rejected adapter is disposed
     before the error propagates.
3. **Tool permissions**: `evaluateToolPermission(spec)` maps `allow -> allowed`, `deny -> denied`,
   `ask -> needs-approval` (`DefaultAgentToolPolicy` is the same function as a policy object).
   `assertToolAllowed(spec)` throws `AgentError` with `details { category: "tool-denied", tool, decision }`
   unless the decision is `allowed`. `needs-approval` is never auto-executed: callers must resolve
   approval to an explicit `allow` before starting a run.
4. **`AgentRuntime`** (`{ registry, provider?, logger?, events? }`):
   - `run(agentId, task, options?): Promise<AgentRunHandle>` (async because `AgentFactory.create` may
     be async). It validates the task and every tool spec first (denied / needs-approval tools reject
     with `AgentError` category `tool-denied` before any adapter is created), builds the
     `AgentRequest` (`input: task.task`, `sessionId`, `variables`, `options: { tools }`), creates the
     adapter through the registry and delegates to `createAgentRun` with a runtime-owned `runId`
     and the same cancel/timeout/failure semantics.
   - The runtime fills `AgentRunOptions.context` (`runId`, `agentId`, `sessionId`, `signal`,
     `metadata`, `services.provider`) and `AgentRunOptions.provider`. The controller replaces
     `context.runId` and `context.signal` with the canonical run id and cancellation signal.
   - `events` is accepted and stored for future run-event emission; no new events are emitted in
     this change.
5. **Direction and lifecycle**: `agent-runtime.ts` imports only `@nexus/contracts`; it defines no
   dependency on B1's `ProviderRuntime` or on provider adapters/factories/registries. The agent
   runtime passes the provider port through as a capability and **never creates, owns or disposes
   providers**.

## Consequences

- Existing `AgentAdapter`/`AgentFactory` implementations and `createAgentRun` behavior are unchanged;
  `AgentRunOptions` additions are optional.
- Callers get factory discovery, contract-version gating, dispose-on-reject and one tool-permission
  decision model; a run cannot start with a denied or unapproved tool.
- Agent adapters can call `options.provider.invoke()/stream()` without importing provider code;
  provider lifecycle stays with the provider registry/runtime.
- Deferred: agent run event emission, session checkpoint hand-off, streaming tool execution, and
  swapping the structural port for B1's concrete runtime (both satisfy the interface).
