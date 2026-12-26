# Wave 02 Recommendations — Provider / Agent / Session Contracts

**Status:** Proposed for conductor approval (no code in Wave 01.1)
**Owner:** A3 — Architecture Contract Engineer
**Inputs:** [reviews/README.md](../architecture/reviews/README.md), [ADR-009](../architecture/adr/ADR-009-provider-runtime-contract-baseline.md), [ADR-010](../architecture/adr/ADR-010-agent-runtime-contract-baseline.md), [ADR-011](../architecture/adr/ADR-011-session-manager-contract-baseline.md)

Ordered so each step builds only on earlier steps and keeps the tree green. All contract changes are
**additive / minor** and must ship with contract tests and the doc/registry updates listed in
`docs/architecture/contracts.md` §10. No new top-level package or module is introduced.

## R0 — Guardrails before any contract change

| Step | Work | Acceptance criteria |
| --- | --- | --- |
| R0.1 | Add a lint rule / contract test that forbids domain cross-imports: `session.ts` must not import `provider`/`agent`; `provider.ts` must not import `agent`/`session`; `agent.ts` may import `provider`/`session` only as `import type`. | Red/green test fails if an import is added; `npm run verify` passes on current code. |
| R0.2 | Add a helper to bump a domain contract version in `ContractRegistry` + `DefaultCompatibilityMatrix` + `contracts.md` + `forward-compatibility.md` in one change (documented checklist, no code). | Checklist exercised by R1. |

## R1 — Shared primitives (prerequisite for Provider and Agent)

| Step | Work | Acceptance criteria |
| --- | --- | --- |
| R1.1 | Extract shared `capability.ts` (`CapabilityDescriptor`, `CapabilityRegistry`) and a shared usage type; keep re-exports from `provider.ts` and `agent.ts`. | Existing provider-registry tests pass unchanged; no deep imports. |
| R1.2 | Export `PROVIDER_ID_PATTERN` from `@nexus/contracts`; core `provider-registry.ts` imports it. | Core no longer defines the pattern locally; tests for invalid ids pass. |
| R1.3 | Add `AgentError` (code `NEXUS_AGENT`) and `SessionError` (code `NEXUS_SESSION`) subclasses of `NexusError`, with `details.category` convention. | `errors.test.ts` covers code, serialization, `cause`, `retryable`; no new error codes added. |

## R2 — Provider runtime contract (`provider@1.1.0`)

| Step | Work | Acceptance criteria |
| --- | --- | --- |
| R2.1 | Add `ModelId`, `ModelRef`, `ModelDescriptor`, `ModelCapabilityDescriptor`, `ProviderUsage`. | Type tests + contract tests compile; `ContractRegistry.provider = "1.1.0"`; matrix updated. |
| R2.2 | Add `ProviderMessage`, `ProviderRequest`, `ProviderResponse`, `ProviderStreamChunk`, `ProviderToolCall`, `ProviderToolResult`, `ProviderInvokeOptions`. | Additive only; existing tests and `ProviderAdapter` implementations still type-check. |
| R2.3 | Extend `ProviderAdapter` with optional `invoke?`, `stream?`, `listModels?`; add `ProviderErrorCategory` helper/typing for `ProviderError.details`. | A fake adapter implementing only `descriptor` still satisfies `ProviderAdapter`. |
| R2.4 | Emit `nexus.provider.request.{started,completed,failed}` from a provider runtime module; add payloads to `events.ts` (additive). | Event ordering + correlationId tests; payload carries providerId/modelId/usage/error. |
| R2.5 | Add provider runtime module (later package/module, not core-inline): model resolution, timeout/cancellation via `AbortSignal`/`timeoutMs`, usage metrics. | Timeout test asserts `ProviderError` with category `timeout`, `retryable: true`; abort → category `cancelled`. |

## R3 — Session manager contract (`session@1.1.0`)

| Step | Work | Acceptance criteria |
| --- | --- | --- |
| R3.1 | Add optional fields to `SessionDescriptor` (`workspaceId?, status?, contractVersion?, revision?`) and `SessionMessage` (`sequence?, correlationId?, causationId?, runId?, toolCallId?, toolName?, parts?, idempotencyKey?`). | Existing `SessionStore` fakes compile unchanged; `ContractRegistry.session = "1.1.0"`. |
| R3.2 | Add `SessionCheckpoint`, `SessionListFilter`, `MessagePage`, `ResumeView`; add optional `SessionStore` methods and/or capability interfaces `SessionResumable`, `SessionCheckpointStore`. | Adding optional/separate interfaces only; no required method added. |
| R3.3 | Ship an in-memory `SessionStore` (tests + reference); optional `SessionError` categories for not-found/conflict/revision-mismatch. | Tests: monotonic `sequence`, idempotency key, cursor pagination, checkpoint/restore round trip. |
| R3.4 | Workspace isolation + optimistic concurrency semantics. | Cross-workspace `get`/messages returns `NotFoundError`; `appendMessageIfRevision` rejects mismatch with `SessionError` (`revision-mismatch`). |
| R3.5 | SQLite-backed store as a `NexusModule` over the `Database` interface (atomic append/checkpoint via transaction). | Core never imports `SqliteDatabase`; migration + store tests pass via `Database`. |

## R4 — Agent runtime contract (`agent@1.1.0`)

| Step | Work | Acceptance criteria |
| --- | --- | --- |
| R4.1 | Add `AGENT_ID_PATTERN`, optional `AgentDescriptor.contractVersion`; add optional `AgentContext` fields (`config?, events?, services?`). | Existing `AgentFactory` implementations compile unchanged. |
| R4.2 | Add `AgentRun`, `AgentRunState`, `AgentRunEvent`, `AgentContentPart`, `AgentTaskInput`/`AgentTaskOutput`, optional `AgentAdapter.createRun`. | Run-state transition tests; cancellation/timeout maps to `AgentError` category `cancelled`/`timeout`. |
| R4.3 | Add `AgentToolDefinition`, `AgentToolCall`, `AgentToolResult`, `ToolPermission`; define runtime tool policy (`allow/deny/ask`). | Denied tool → `AgentError` (`tool-denied`); allowed tool → event `nexus.agent.tool.completed`. |
| R4.4 | Add `AgentRegistry` (core, mirrors `ProviderRegistry`) with id/capability validation and contract gate; emit `nexus.agent.*` events. | Duplicate/malformed id rejected; contract mismatch → `ContractError`; events carry agentId/runId/sessionId. |
| R4.5 | Wire agent run ↔ session checkpoint (resume hand-off) without direct imports (ids + optional port). | Integration test: cancelled run resumes from latest checkpoint; session module not imported by agent contract. |

## R5 — Verification & documentation closure

| Step | Work | Acceptance criteria |
| --- | --- | --- |
| R5.1 | Update `contracts.md`, `forward-compatibility.md`, compatibility matrix for all three domains. | Docs describe 1.1.0 domains; global `CONTRACT_VERSION` unchanged. |
| R5.2 | Add contract tests per new type/behavior; map them in `contracts.md` §9. | `npm run verify` green (format, lint, build, typecheck, test). |
| R5.3 | Record Wave 02 implementation ADRs only if a package/boundary changes; otherwise the contract baseline ADRs 009–011 stand. | No new package introduced without an accepted ADR. |

## Approval requests for the conductor

1. Approve the contract baselines in ADR-009/010/011 as the Wave 02 starting point.
2. Approve minor bumps `provider@1.1.0`, `agent@1.1.0`, `session@1.1.0` (additive, no existing API removal).
3. Approve the error approach: add `AgentError`/`SessionError` subclasses over reserved codes; keep single `NEXUS_*_PROVIDER/AGENT/SESSION` codes with `details.category` (no new codes).
4. Approve namespace reservation `nexus.provider.*`, `nexus.agent.*`, `nexus.session.*` for runtime events.
5. Confirm no new top-level package is expected in Wave 02 (all implementations via `NexusModule`s in existing packages or a separately approved package).
