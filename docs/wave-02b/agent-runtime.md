# Wave 02-B — Agent runtime (B2)

**Status:** Implemented (additive; `agent@1.1.0` stays valid)
**Owner:** B2 — Agent Runtime Engineer
**ADR:** [ADR-017](../architecture/adr/ADR-017-agent-runtime-provider-port.md)
**Code:** `packages/contracts/src/agent.ts`, `packages/core/src/agent-runtime.ts`
**Tests:** `packages/core/test/agent-runtime-service.test.ts`

## What was added

### Contracts (`@nexus/contracts`, additive)

| Member | Shape | Notes |
| --- | --- | --- |
| `AgentProviderPort` | `invoke(request, options?)`, optional `stream(request, options?)` | Structural provider port; Agent -> Provider only, `provider.ts` never imports `agent.ts` |
| `AgentToolDecision` | `"allowed" \| "denied" \| "needs-approval"` | Result of evaluating `AgentToolSpec.permission` |
| `AgentToolPolicy` | `evaluate(spec: AgentToolSpec): AgentToolDecision` | Pluggable policy shape |
| `AgentRunOptions.context?` | `AgentExecutionContext` | Optional; filled by `AgentRuntime`, ignored by older adapters |
| `AgentRunOptions.provider?` | `AgentProviderPort` | Optional; filled by `AgentRuntime`, ignored by older adapters |

`AgentDescriptor.contractVersion`, `AgentToolSpec`, `AgentTaskInput` and the Wave 02-A run
skeleton are unchanged.

### Runtime (`@nexus/core`)

- `AGENT_ID_PATTERN` = `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`.
- `AgentRegistry`: `registerFactory(factory, { replace? })`, `unregister(id)`, `has(id)`, `get(id)`,
  `list()`, async `create(id, config?, context?)`.
- `evaluateToolPermission(spec)`, `DefaultAgentToolPolicy`, `assertToolAllowed(spec)`.
- `AgentRuntime`: `new AgentRuntime({ registry, provider?, logger?, events? })` and async
  `run(agentId, task, { sessionId?, signal?, timeoutMs?, context? }?): Promise<AgentRunHandle>`.

## Rules decided

| Situation | Result |
| --- | --- |
| Invalid factory agent id | `ValidationError` (`details.agentId`) |
| Duplicate factory id | `ConflictError` unless `{ replace: true }` |
| Unregistered agent on `create`/`run` | `NotFoundError` (`details.agentId`) |
| Factory throws/rejects | `AgentError` category `agent-failed`, `cause` preserved |
| Adapter descriptor id != agent id / missing name, version, capabilities, run() | `AgentError` category `agent-failed`; adapter disposed |
| Descriptor `contractVersion` present and incompatible | `ContractError` from `assertDomainContractCompatible("agent", ...)`; adapter disposed |
| Descriptor `contractVersion` absent | Accepted (1.0.0-compatible); `1.0.0` and `1.1.0` accepted |
| Tool `permission: allow` | `allowed` |
| Tool `permission: deny` | `denied`; `assertToolAllowed` throws `AgentError` `{ category: "tool-denied", tool, decision: "denied" }` |
| Tool `permission: ask` | `needs-approval`; never auto-executed, `assertToolAllowed` throws `tool-denied` with `decision: "needs-approval"` unless approval resolved to `allow` |
| Tool list in `run` contains non-allowed spec | Rejected before adapter creation with `AgentError` category `tool-denied` |
| Malformed task/tool spec | `ValidationError` |
| Cancel / timeout / adapter failure | Unchanged `createAgentRun` semantics: `cancelled` / `timeout` / `agent-failed` |

## Request and options built by `AgentRuntime.run`

```ts
AgentRequest = {
  input: task.task,
  sessionId,            // options.sessionId ?? options.context?.sessionId (when set)
  variables,            // task.variables (when set)
  options: { tools },   // validated copy of task.tools (default [])
}

AgentRunOptions = {
  signal,               // controller-owned cancellation signal
  timeoutMs,            // options.timeoutMs (when set)
  provider,             // runtime provider port (when configured)
  context: {            // runtime build; controller overrides runId and signal
    runId, agentId, sessionId, signal,
    services: { provider }, // when a provider port is configured
    ...options.context,  // metadata / extra fields merged
  },
}
```

## Boundaries

- `packages/core/src/agent-runtime.ts` imports only `@nexus/contracts`; it does **not** import the
  provider runtime, provider registry or B1's `ProviderRuntime` class.
- The provider port is structural: any object with `invoke` (and optional `stream`) satisfies it.
- `AgentRuntime` never creates, owns or disposes providers; lifecycle stays with the provider side.
- `AgentRuntime.events` is accepted and stored but no agent events are emitted yet.

## Out of scope / follow-ups

- Emitting `nexus.agent.run.*` events.
- Session checkpoint hand-off and tool execution.
- Replacing the structural port with B1's concrete provider runtime in composition roots.
