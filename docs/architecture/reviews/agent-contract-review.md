# Agent Runtime Contract Review

**Status:** Wave 01.1 review (proposals are Wave 02, not accepted yet)
**Owner:** A3 — Architecture Contract Engineer
**Contract:** `agent` (currently 1.0.0 — see `packages/contracts/src/contract.ts:31`)
**Related:** [ADR-010](../adr/ADR-010-agent-runtime-contract-baseline.md), [ADR-006](../adr/ADR-006-adapter-abstractions.md), [provider-contract-review.md](./provider-contract-review.md), [dependency-graph.md](./dependency-graph.md)

> Everything marked **Proposed (Wave 02)** is a sketch only. No runtime code changes are made in Wave 01.1. All proposals below are additive and versioned.

## 1. Current state (what exists today)

| Symbol | Location | Notes |
| --- | --- | --- |
| `AgentDescriptor` | `packages/contracts/src/agent.ts:4` | `id`, `name`, `version`, `description?`, `capabilities` — **no `contractVersion`** |
| `TokenUsage` | `packages/contracts/src/agent.ts:12` | `inputTokens?`, `outputTokens?`, `totalTokens?` |
| `FinishReason` / `FinishReasons` | `packages/contracts/src/agent.ts:18` | `stop \| length \| cancelled \| content_filter \| error \| unknown` |
| `AgentRequest` | `packages/contracts/src/agent.ts:22` | `input: string`, `sessionId?`, `variables?`, `options?` (untyped `Record<string, unknown>`) |
| `AgentResponse` | `packages/contracts/src/agent.ts:29` | `output: string`, `sessionId?`, `finishReason`, `usage?`, `metadata?` |
| `AgentRunOptions` | `packages/contracts/src/agent.ts:37` | `signal?: AbortSignal`, `timeoutMs?: number` |
| `AgentAdapter` | `packages/contracts/src/agent.ts:42` | `descriptor`, `run(request, options?)`, optional `dispose()` |
| `AgentContext` | `packages/contracts/src/agent.ts:48` | `agentId`, `logger`, `provider?: ProviderDescriptor` |
| `AgentFactory` | `packages/contracts/src/agent.ts:54` | `agentId`, `create(config, context)` |
| `NEXUS_AGENT` code | `packages/contracts/src/errors.ts:10` | reserved code; **no `AgentError` subclass** |
| Agent events | — | none exist |
| Agent lifecycle | — | none exist (only `run`/`dispose`) |

**Summary:** Wave 01 defines a single-shot request/response adapter. Identity is an id + descriptor, execution is one `run()` Promise, cancellation is an `AbortSignal`/timeout pair, and there is no run state, streaming, tools, permissions, lifecycle, events, or dedicated error type. The agent contract imports `CapabilityDescriptor` and `ProviderDescriptor` from `provider.ts` (type-only edge Agent → Provider).

## 2. Gaps

### G-A1 — No agent definition/identity registry or contract-version gate
`AgentDescriptor` (`agent.ts:4`) has no `contractVersion`, unlike `ProviderDescriptor` (`provider.ts:24`). There is no `AgentRegistry`, no exported agent-id pattern (`AgentFactory.agentId` at `agent.ts:55` is never validated by any core code), and no compatibility check when an agent adapter is created. Agent capabilities exist but are not validated by any `CapabilitySet` equivalent.

### G-A2 — No agent lifecycle
There are no agent states. The runtime only sees `run()` and `dispose()`. There is no init/start/stop, no readiness/initialised distinction, and no way for an agent module to be coordinated by kernel lifecycle beyond being registered as a `NexusModule`. (The kernel lifecycle at `lifecycle.ts:58` covers modules, not agent instances.)

### G-A3 — Execution context is under-specified
`AgentContext` (`agent.ts:48`) carries only `agentId`, `logger`, and an optional `provider: ProviderDescriptor` (a descriptor, not a usable client). It lacks `config: ReadonlyConfig`, `events: EventPublisher`, `services`, a `runId`/correlation id, and access to a session port. Agents cannot resolve a provider to call, cannot read validated config sections, and cannot emit correlated events.

### G-A4 — No tool permissions or tool-call protocol
There is no `ToolDefinition`, `ToolCall`, `ToolResult`, `ToolPermission`, or `ToolPolicy` type. `AgentRequest.options` and `AgentResponse.metadata` are untyped bags. There is no declared rule for which tools an agent may invoke, who approves them, or how a tool invocation is represented in a run.

### G-A5 — Task input/output is too narrow
`AgentRequest.input` is a single `string` (`agent.ts:23`) and `AgentResponse.output` is a single `string` (`agent.ts:30`). There is no content-part model (text/image/file), no structured task payload, no `causationId`/correlation, and no response parts for tool calls.

### G-A6 — No run state or streaming
`run()` returns one final `AgentResponse`. There is no `AgentRun` handle, no run id, no run status (`queued/running/waiting-for-tool/completed/cancelled/failed`), no step/turn model, and no streaming of partial output or tool calls. Long-running agents cannot be observed or paused.

### G-A7 — Cancellation and failure recovery lack contract semantics
`AgentRunOptions` (`agent.ts:37`) has `signal` and `timeoutMs`, but the contract does not say who enforces the timeout, what error type/code is thrown on cancellation or timeout, whether a partial result may be returned, or how retries work. There is no retry/backoff hook and no checkpoint hand-off to the session manager.

### G-A8 — No dedicated error type and no events
`NEXUS_AGENT` is reserved (`errors.ts:10`) but there is no `AgentError` subclass; adapters must construct `new NexusError(msg, { code: NEXUS_AGENT })` directly. There are no `nexus.agent.*` event types or payloads, so runs are not observable on the event bus.

### G-A9 — Provider/session coupling is implicit
`AgentContext.provider?` exposes a `ProviderDescriptor` but not a provider invoker; connecting an agent to a provider's `invoke` is undefined. `AgentRequest.sessionId` is an untyped string with no contract for how the agent reads/appends session messages. Cross-domain references should stay **primitive identifiers** (ids) rather than imported types wherever possible.

## 3. Proposed contract shapes (Wave 02 — additive, `agent@1.1.0`)

Sketches only. Existing `AgentRequest`/`AgentResponse`/`AgentAdapter.run` remain valid; new fields are optional and new types are additive.

```ts
// Proposed (Wave 02) — packages/contracts/src/agent.ts (additive)

export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

export type AgentId = string;
export type RunId = string;

export const AgentRunStates = [
  "queued",
  "running",
  "waiting_for_tool",
  "completed",
  "cancelled",
  "failed",
] as const;
export type AgentRunState = (typeof AgentRunStates)[number];

/** Structured task input part (text-only in 1.1; more modalities later). */
export interface AgentContentPart {
  type: "text" | "image" | "file";
  text?: string;
  uri?: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentToolDefinition {
  name: string;
  description?: string;
  /** JSON-schema-like parameter description; opaque to the contract. */
  parameters?: Record<string, unknown>;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentToolResult {
  toolCallId: string;
  content: string;
  isError?: boolean;
}

/** Tool permission policy attached to an agent definition. */
export interface ToolPermission {
  tool: string;
  mode: "allow" | "deny" | "ask";
  constraints?: Record<string, unknown>;
}

export interface AgentExecutionContext {
  readonly runId: RunId;
  readonly agentId: AgentId;
  /** Session this run is attached to, if any (primitive id, no session import). */
  readonly sessionId?: string;
  readonly correlationId?: string;
  /** Port for provider invocation, resolved by the runtime (see dependency graph). */
  readonly provider?: {
    readonly providerId: string;
    readonly modelId?: string;
  };
  readonly tools?: readonly AgentToolDefinition[];
  readonly toolPermissions?: readonly ToolPermission[];
}

export interface AgentTaskInput {
  parts: readonly AgentContentPart[];
  variables?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface AgentTaskOutput {
  parts: readonly AgentContentPart[];
  toolCalls?: readonly AgentToolCall[];
  finishReason: FinishReason;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  metadata?: Record<string, unknown>;
}

/** Live handle for an in-flight run (state, cancellation, result). */
export interface AgentRun {
  readonly id: RunId;
  readonly agentId: AgentId;
  readonly state: AgentRunState;
  readonly signal: AbortSignal;
  cancel(reason?: string): void;
  result(): Promise<AgentResponse>;
  /** Optional streaming of progress events. */
  progress?(): AsyncIterable<AgentRunEvent>;
}

export interface AgentRunEvent {
  runId: RunId;
  state: AgentRunState;
  at: string;
  delta?: string;
  toolCall?: AgentToolCall;
  toolResult?: AgentToolResult;
  error?: SerializedNexusError;
}

/** Optional additions to AgentContext (all optional → non-breaking). */
export interface AgentContextExtensions {
  readonly config?: ReadonlyConfig;
  readonly events?: EventPublisher;
  readonly services?: ServiceRegistry;
}

/** Optional additions to AgentAdapter (all optional → non-breaking). */
export interface AgentRuntimeExtensions {
  readonly contractVersion?: SemVer;
  createRun?(request: AgentRequest, options?: AgentRunOptions): AgentRun;
  dispose?(): void | Promise<void>;
}
```

**Error model (proposal):** add `AgentError extends NexusError` with code `NEXUS_AGENT` and optional `details.category` (`invalid-request | cancelled | timeout | tool-denied | tool-failed | provider-failed | max-steps | internal`) plus `retryable`. This is an additive subclass over the already-reserved code (`errors.ts:10`), consistent with ADR-005.

**Timeout/cancellation semantics (proposal):** the *runtime* (not the adapter) enforces `timeoutMs` and observes `signal`. On abort/timeout the run transitions to `cancelled`/`failed`, `result()` rejects with `AgentError` (`category: "cancelled"` or `"timeout"`, `retryable` per category), and any partial output is carried in `AgentResponse.metadata` rather than silently dropped. `finishReason: "cancelled"` (already in `agent.ts:18`) is the successful-termination counterpart.

**Failure recovery (proposal):** retries/backoff are driven by the runtime using `AgentError.retryable`; agents expose no retry loop of their own. Hand-off state for resume is a session checkpoint (see [session-contract-review.md](./session-contract-review.md)), not agent-local state.

**New events (proposal, additive):** `nexus.agent.registered`, `nexus.agent.run.started`, `nexus.agent.run.completed`, `nexus.agent.run.failed`, `nexus.agent.tool.requested`, `nexus.agent.tool.completed` under the `nexus.agent.` namespace, with `{ agentId, runId, sessionId?, correlationId?, state?, error? }`.

## 4. Compatibility and evolution notes

- **Bump:** `agent` contract 1.0.0 → **1.1.0** (minor) for the additive types; update `ContractRegistry` (`contract.ts:31`) and `DefaultCompatibilityMatrix` (`contract.ts:109`), plus `contracts.md` and `forward-compatibility.md`.
- **`AgentContext.provider` change:** currently `ProviderDescriptor` (`agent.ts:50`). Proposed `AgentExecutionContext.provider` is a lightweight `{ providerId, modelId? }` port. To avoid a breaking change, keep the existing `AgentContext.provider?` field and add the new port separately (or as an optional field) until a major bump.
- **Adding optional members** to `AgentContext`/`AgentAdapter` is safe for implementers. Making any proposed method **required** later is a major change.
- **Dependency:** agent may type-import `provider` (already does) and `session` only one-way. It must never be imported by provider or session. Cross-domain references (`sessionId`, `providerId`, `modelId`) stay as primitive strings at runtime so persistence layers do not need to import agent types.
- **Usage type:** `TokenUsage` (`agent.ts:12`) should become an alias of the provider/shared usage type to avoid duplication; keep the export for compatibility.
- **Capability validation:** Wave 02 should validate `AgentDescriptor.capabilities` with the same rules as `ProviderRegistry.validateAdapter` (unique ids, SemVer) and gate `contractVersion` when present, mirroring the provider path.

## 5. Wave 02 follow-ups (not implemented here)

1. Add `AgentError` (NEXUS_AGENT) with category + retryable; add `AGENT_ID_PATTERN`, `AgentDescriptor.contractVersion?`.
2. Add extended `AgentContext` fields (`config`, `events`, `services`) as optional.
3. Add `AgentRun`/`AgentRunState`/`AgentRunEvent` and optional `AgentAdapter.createRun`.
4. Add tool types (`AgentToolDefinition`, `AgentToolCall`, `AgentToolResult`, `ToolPermission`) and structured input/output parts.
5. Add an `AgentRegistry` (core) mirroring `ProviderRegistry` (register/validate/create, contract gate) and emit `nexus.agent.*` events.
6. Add contract tests for cancellation/timeout semantics, tool permission policy, and run-state transitions.
