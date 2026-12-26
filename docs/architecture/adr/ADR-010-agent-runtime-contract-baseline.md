# ADR-010: Agent runtime contract baseline

- **Status:** Accepted
- **Date:** 2026-12-26
- **Wave:** 01.1 (Stabilization & Hardening)
- **Contract:** `agent` (1.0.0 baseline; additive 1.1.0 proposals for Wave 02)

## Context

Wave 01 defined a single-shot agent adapter: `AgentDescriptor`, `AgentRequest`/`AgentResponse`,
`AgentRunOptions` (`signal`, `timeoutMs`), `AgentAdapter.run`, `AgentFactory`
(`packages/contracts/src/agent.ts`). There is no agent registry or contract-version gate, no agent
lifecycle, no run state or streaming, no tool permission model, no `AgentError` (only the reserved
`NEXUS_AGENT` code) and no `nexus.agent.*` events. `AgentContext` exposes only a
`ProviderDescriptor` and lacks config/events/services. Wave 02 needs an agent contract baseline that
supports multi-step, tool-using, cancellable runs without coupling to providers or sessions.

## Decision

1. **Adopt the Wave 01 agent contract as the baseline** and keep it unchanged: `AgentDescriptor`,
   `AgentRequest`, `AgentResponse`, `AgentRunOptions`, `AgentAdapter`, `AgentContext`,
   `AgentFactory`, `FinishReason`, `TokenUsage`.
2. **Extend additively (minor bump `agent@1.1.0`) in Wave 02** with proposed shapes:
   - Identity: `AGENT_ID_PATTERN`, optional `AgentDescriptor.contractVersion`, and a future
     `AgentRegistry` mirroring `ProviderRegistry` (validation + contract gate).
   - Execution context: optional `AgentContext` fields (`config`, `events`, `services`, run id,
     provider port `{ providerId, modelId? }`).
   - Runs/lifecycle: `AgentRun`, `AgentRunState` (`queued | running | waiting_for_tool | completed |
     cancelled | failed`), `AgentRunEvent`, optional `AgentAdapter.createRun`/`run` streaming;
     run states are distinct from kernel/module lifecycle states.
   - Tools: `AgentToolDefinition`, `AgentToolCall`, `AgentToolResult`, `ToolPermission`
     (`allow | deny | ask`) and structured `AgentContentPart` task I/O.
   - Errors: add `AgentError` (code `NEXUS_AGENT`, additive subclass) with `details.category` and
     `retryable`.
   - Cancellation/recovery: the runtime enforces `signal`/`timeoutMs`, maps abort to `AgentError`
     (`cancelled`/`timeout`), preserves partial output in metadata, and drives retries from
     `retryable`; resume state lives in session checkpoints, not agent-local state.
3. **Reserve `nexus.agent.*`** for runtime events (registered, run started/completed/failed, tool
   requested/completed).
4. **Direction constraint:** agent may type-import `provider` (already true, `agent.ts:1-2`) and may
   reference session ids/ports one-way; `provider` and `session` never import `agent`.

## Consequences

- Existing single-shot agents remain valid; new capabilities are optional and feature-detected.
- An `AgentError` subclass over the reserved `NEXUS_AGENT` code is a minor change consistent with
  ADR-005; no new error codes are introduced.
- Tool execution and permissions are enforced by the runtime layer, keeping adapters simple and
  auditable; a denied tool yields a typed `AgentError`, never a raw string throw.
- A provider must never call back into an agent (no Provider → Agent edge); tools are handed to the
  provider inside the request by the agent layer.
- Review detail and gap evidence: `docs/architecture/reviews/agent-contract-review.md`.
