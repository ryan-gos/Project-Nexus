# Architecture Contract Reviews — Wave 01.1

**Status:** Wave 01.1 review complete; Wave 02-A implementation landed (ADR-012, ADR-013, ADR-014, ADR-015)

> **Wave 02-A note:** the additive domain contracts were implemented in Wave 02-A under ADR-012 (domain
> version registry and gate: `provider`/`agent`/`session` 1.1.0), ADR-013 (provider runtime),
> ADR-014 (agent runtime) and ADR-015 (session runtime). The implemented names differ in places from
> the proposal sketches below (for example `ModelMetadata`, `ProviderInvokeOptions`, `AgentRunHandle`,
> `ResumeResult`); the code, ADRs and `docs/architecture/contracts.md` are authoritative. The review
> text is kept as the Wave 01.1 historical record.
**Owner:** A3 — Architecture Contract Engineer
**Scope:** Provider Runtime, Agent Runtime, Session Manager public contracts (review only — no runtime implementation, no code changes)

This directory reviews the three future core domains' public contracts against the Wave 01 code and
docs, records the gaps, and proposes additive, versioned contract shapes for Wave 02. Nothing here
changes existing public APIs; every proposal is marked **Proposed (Wave 02)**.

## Index

| Document | Domain | Purpose |
| --- | --- | --- |
| [provider-contract-review.md](./provider-contract-review.md) | Provider Runtime | Identity/model refs, capabilities, protocol adapter, request/response/streaming/tools, cancellation, error classification |
| [agent-contract-review.md](./agent-contract-review.md) | Agent Runtime | Definition/identity, lifecycle, execution context, tool permissions, task I/O, run state, cancellation/recovery |
| [session-contract-review.md](./session-contract-review.md) | Session Manager | Identity, lifecycle, message/event correlation, persistence, checkpoints, resume, multi-session isolation |
| [dependency-graph.md](./dependency-graph.md) | Cross-cutting | Domain + package dependency graph and acyclicity argument |
| [../../wave-02/recommendations.md](../../wave-02/recommendations.md) | Cross-cutting | Ordered Wave 02 interface implementation recommendations + acceptance criteria |

## Decisions recorded (ADRs)

| ADR | Title |
| --- | --- |
| [ADR-009](../adr/ADR-009-provider-runtime-contract-baseline.md) | Provider runtime contract baseline |
| [ADR-010](../adr/ADR-010-agent-runtime-contract-baseline.md) | Agent runtime contract baseline |
| [ADR-011](../adr/ADR-011-session-manager-contract-baseline.md) | Session manager contract baseline |

## Summary of findings

### Provider Runtime — top findings

| ID | Finding | Severity |
| --- | --- | --- |
| G-P1 | No model identity / `ModelRef` and no `listModels` | High |
| G-P3 | No invocation surface: request/response abstraction, streaming, tool calls | High |
| G-P5 | Error classification is a single code + `retryable` flag; no category | Medium |
| G-P4 | No timeout/cancellation on the provider boundary | Medium |
| G-P2 | No model-level capability descriptor (context window, modalities…) | Medium |
| G-P7 | Provider id pattern lives in core, not contracts | Low |

### Agent Runtime — top findings

| ID | Finding | Severity |
| --- | --- | --- |
| G-A6 | No run state / streaming / run handle | High |
| G-A4 | No tool permissions or tool-call protocol | High |
| G-A3 | Execution context lacks config/events/services/provider port and run id | Medium |
| G-A1 | No agent registry, id validation, or `contractVersion` gate | Medium |
| G-A7 | Cancellation/timeout/failure-recovery semantics undefined | Medium |
| G-A8 | No `AgentError` subclass (code reserved) and no `nexus.agent.*` events | Medium |

### Session Manager — top findings

| ID | Finding | Severity |
| --- | --- | --- |
| G-S4 | No checkpoints | High |
| G-S5 | No resume mechanism / cursor pagination | High |
| G-S6 | No multi-session isolation (workspace/owner scope, concurrency) | High |
| G-S2 | No message/event correlation | Medium |
| G-S1 | No session lifecycle/status; bare hard delete | Medium |
| G-S7 | No monotonic ordering / idempotency key | Medium |

## Cross-cutting findings

| Concern | Finding | Resolution / decision |
| --- | --- | --- |
| Dependency direction | Provider must not depend on Agent/Session. Today Agent → Provider (type-only, `agent.ts:1-2`); Session is independent. | Keep Agent → Provider one-way; add lint/contract guard in Wave 02 ([dependency-graph.md](./dependency-graph.md) §4). |
| Acyclicity | No cycle today; proposed edges keep topological order `shared, session, provider, agent`. | Forbidden edges documented; provider never calls back into agent. |
| Event model | Only `nexus.core.provider.*` exists; no agent/session events. Payloads carry `SerializedNexusError` and envelopes carry `correlationId`/`causationId`. | Runtime domain events use `nexus.provider.*`, `nexus.agent.*`, `nexus.session.*` (not `nexus.core.*`); additive payload fields. |
| Error model | `ProviderError` exists; `NEXUS_AGENT`/`NEXUS_SESSION` reserved without subclasses (`errors.ts:10-11`). | Add `AgentError`/`SessionError` subclasses (minor); classify via `details.category` + `retryable`, keep single codes. |
| Lifecycle coordination | Kernel/module lifecycle exists (`lifecycle.ts`); agent run and session lifecycles undefined. | Domain run/session states are separate from kernel states; runtime modules are `NexusModule`s; stop drains runs. |
| Contract version evolution | Domain checks currently compare against global `CONTRACT_VERSION` (`provider-registry.ts:159`). | Bump domain contracts to `1.1.0` (additive); do not bump global `CONTRACT_VERSION`; gate against `ContractRegistry.<domain>`. |
| Duplicate responsibilities | `CapabilityDescriptor` + `TokenUsage` live in `provider.ts`/`agent.ts` and are shared across domains. | Factor `capability.ts`/`usage` shared primitives in Wave 02; keep re-exports for compatibility. |
| Interfaces vs implementers | Adding required methods to `SessionStore` (or `ProviderAdapter`/`AgentAdapter`) breaks implementers. | New methods are **optional** or live in separate capability interfaces; required promotion is a major bump. |

> **Wave 02-A note (D1 resolved):** `ProviderRegistry.create` now gates provider adapters against the
> provider domain contract version (`ContractRegistry.provider = 1.1.0`) through
> `assertDomainContractCompatible("provider", ...)`; the global `CONTRACT_VERSION` stays `1.0.0`.
> See [contract-versioning.md](../contract-versioning.md) §2 and [ADR-012](../adr/ADR-012-domain-contract-version-registry.md).

## Decisions

1. **Review-only scope honored:** no change to `packages/*/src`, no new package/module.
2. **Additive and versioned:** all proposed contract shapes are optional fields / new types; each domain bumps minor (1.0.0 → 1.1.0) in Wave 02, tracked in `ContractRegistry` and `DefaultCompatibilityMatrix`.
3. **No new error codes:** reuse reserved `NEXUS_AGENT`/`NEXUS_SESSION` via new subclasses; classify within existing codes.
4. **Namespace reservation:** `nexus.provider.*`, `nexus.agent.*`, `nexus.session.*` reserved for runtime domain events; `nexus.core.*` remains kernel/registry-owned.
5. **Cross-domain references are primitive ids** at persistence boundaries; type-only imports only for shared shapes.

## Public API changes proposed (for conductor approval)

None applied in Wave 01.1. The following proposals were reviewed for Wave 02-A and have since been
implemented in adapted form (see the Wave 02-A note above and ADR-012…015); the list below is the
original Wave 01.1 proposal record:

- `provider@1.1.0`: `ModelRef`, `ModelDescriptor`, `ModelCapabilityDescriptor`, `ProviderRequest`, `ProviderResponse`, `ProviderStreamChunk`, `ProviderMessage`, `ProviderToolCall`, `ProviderToolResult`, `ProviderInvokeOptions`, `ProviderErrorCategory`, exported `PROVIDER_ID_PATTERN`; optional `ProviderAdapter.invoke/stream/listModels`.
- `agent@1.1.0`: `AgentError`, `AGENT_ID_PATTERN`, `AgentRun`, `AgentRunState`, `AgentRunEvent`, tool types, structured task I/O; optional `AgentContext`/`AgentAdapter` extensions; optional `AgentDescriptor.contractVersion`.
- `session@1.1.0`: `SessionError`, `SessionCheckpoint`, `SessionResumable`, `SessionCheckpointStore`, `SessionListFilter`, `MessagePage`, `ResumeView`; optional `SessionDescriptor`/`SessionMessage` fields and optional `SessionStore` methods.

Wave 02 implementation order and acceptance criteria: [../../wave-02/recommendations.md](../../wave-02/recommendations.md).
