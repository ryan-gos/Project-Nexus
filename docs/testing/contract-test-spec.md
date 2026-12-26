# Contract Test Specification — Provider / Agent / Session

**Status:** Wave 01.1 (Stabilization & Hardening) + Wave 02-A implemented (ADRs 012-015) + Wave 02-B implemented (ADRs 016-017)
**Owner:** A4 — QA & Regression Engineer (Wave 02-B verification by B3 — Integration & QA Engineer)
**Sources of truth:** `packages/contracts/src`, `docs/architecture/contracts.md`, `docs/architecture/reviews/*`, `docs/architecture/adr/ADR-009..011`, `docs/architecture/adr/ADR-016..017`, `docs/wave-02/recommendations.md`
**Guard suites:** `tests/wave-01.1-contracts.test.ts` (runtime invariants + static declaration/import guards), `tests/wave-02a-contracts.test.ts` (Wave 02-A A1/A2/A3 runtime contracts), `tests/wave-02a-boundaries.test.ts` (additive API, dependency/cycle, error/event, CI/typecheck guards), `tests/wave-02b-provider-runtime.test.ts` (Wave 02-B B1 ProviderRuntime), `tests/wave-02b-agent-runtime.test.ts` (Wave 02-B B2 AgentRegistry/tool policy/AgentRuntime), `tests/wave-02b-boundaries.test.ts` (Wave 02-B additive API vs Wave 02-A baseline, dependency/cycle, error/event, CI/typecheck guards)

This document splits every contract obligation into two layers:

1. **Current (Wave 01) contract invariants** — true of the code shipped today; they MUST stay green.
   Changing one requires an accepted major-bump decision (or the guard test must be updated with the
   change record).
2. **Wave 02 requirements (Proposed)** — derived from `docs/architecture/reviews/*` and ADR-009..011
   (and ordered in `docs/wave-02/recommendations.md`). They were NOT implemented in Wave 01.1. Each
   row states the test that must be written red/green alongside the implementing change.

> **Wave 02-A update (ADRs 012-015):** the additive `provider@1.1.0`, `agent@1.1.0`, `session@1.1.0`
> contracts and minimal runtime skeletons have landed. The "Current (Wave 01)" invariants below that
> describe pre-Wave-02 behavior remain historical: in particular **P-C6 is superseded by ADR-012**
> (`ProviderRegistry.create` now gates via `assertDomainContractCompatible("provider", ...)`, so
> `1.0.0` and `1.1.0` adapters are accepted and `1.2.0` is `consumer-ahead`), and **X-C9 / S-C6** are
> now backed by additive `AgentError` / `SessionError` subclasses. Independent Wave 02-A verification
> lives in `tests/wave-02a-contracts.test.ts` (30 tests) and `tests/wave-02a-boundaries.test.ts`
> (12 tests); see `docs/wave-02a/acceptance-report.md`.
>
> **Wave 02-B update (ADRs 016-017):** the `ProviderRuntime` service (model catalog,
> adapter lifecycle, capability-aware dispatch, timeout/cancel mapping, optional
> metrics/diagnostics/logger hooks, `createProviderRuntimeModule`) and the agent runtime
> service (`AgentRegistry`, tool policy `allow/deny/ask`, `AgentRuntime` with additive
> `AgentRunOptions.context?` / `provider?: AgentProviderPort`) have landed additively over
> `provider@1.1.0` / `agent@1.1.0` with no contract version change. Independent verification:
> `tests/wave-02b-provider-runtime.test.ts` (21 tests), `tests/wave-02b-agent-runtime.test.ts`
> (26 tests), `tests/wave-02b-boundaries.test.ts` (11 tests — additive API vs Wave 02-A baseline
> commit `1a691de`, dependency/cycle guards, error/event consistency, CI/typecheck coverage);
> see `docs/wave-02b/acceptance-report.md`.

Each domain section ends with a **tests-vs-contract consistency matrix** (contract surface → source →
existing test → status → Wave 02 test needed).

## 1. Conventions for contract tests

- Tests import only public package roots (`@nexus/contracts`, `@nexus/core`, `@nexus/infrastructure`).
  Root acceptance suites (`tests/*.test.ts`) additionally read `packages/contracts/src/*.ts` as text
  for static guards (declaration field/optionality snapshots and import-direction checks). Static
  guards never replace runtime tests; they guard surfaces TypeScript erases.
- Assert **stable values** (codes, event type strings, union members, version strings) and **shapes**
  (envelope keys, factory context), never timestamps, generated ids beyond shape, or process state.
- Fakes: in-memory provider adapters, fake stores, `EventBus` from `@nexus/core`. Explicit
  `configOptions: { env: {} }` and a silent logger (`level: "fatal"`) for kernel tests.
- No network, no sleeps, no runtime dependencies; any filesystem fixture uses
  `mkdtemp(join(tmpdir(), "nexus-..."))` and cleanup in `finally`.
- A test that exercises a proposed Wave 02 surface MUST NOT be added to the "current invariants"
  suite; put it behind implementation or mark it skipped with the ADR reference.

## 2. Provider runtime contract

Contract modules: `packages/contracts/src/provider.ts`; runtime: `packages/core/src/provider-registry.ts`.

### 2.1 Current (Wave 01) contract invariants

| ID | Invariant | Code / doc evidence | Test evidence |
| --- | --- | --- | --- |
| P-C1 | `ProviderDescriptor` keeps `id`, `name`, `version`, `contractVersion`, `capabilities` required and `deprecated?` optional; `CapabilityDescriptor` keeps `id`, `version` required and `optional?` optional; `CapabilityRegistry` keeps `capabilities`, `supports`, `require`; `ProviderDeprecation` keeps `since` required and `sunsetDate?`/`message?` optional; `ProviderHealth` keeps `status`, `checkedAt` required and `message?` optional; `ProviderContext` keeps `providerId`, `logger`, `config`, `events`; `ProviderAdapter` keeps `descriptor` required and `healthCheck?`/`dispose?` optional; `ProviderFactory` keeps `providerId` and `create` | `provider.ts:6-60`, `contracts.md` §6 | `tests/wave-01.1-contracts.test.ts` "keeps provider, agent and session contract surfaces additive against the Wave 01 baseline" |
| P-C2 | Provider ids match `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`; malformed ids rejected with `ValidationError`, duplicates with `ConflictError`, unknown create with `NotFoundError` | `provider-registry.ts:21,97-116,137-140`, `contracts.md:87` | `packages/core/test/provider-registry.test.ts` "rejects invalid, duplicate and unknown providers" |
| P-C3 | Capability arrays are validated when an adapter is created: must be an array, each entry an object with non-empty `id` and SemVer `version`, duplicate ids rejected (`ConflictError`); missing capability array `ProviderError` | `provider-registry.ts:23-56,174-203`, `forward-compatibility.md` §3 | `provider-registry.test.ts` "rejects adapters without a capability array or with invalid capability entries", "validates capability descriptors" |
| P-C4 | `CapabilitySet.supports(id, minVersion?)`: absent capability false; no minVersion true when present; invalid minVersion false; minVersion satisfied only when same major and declared version >= required. `require()` throws `ProviderError` with `details.capability/minVersion/available` | `provider-registry.ts:58-87`, `forward-compatibility.md` §3 | `provider-registry.test.ts` "detects capabilities and enforces minimum versions" |
| P-C5 | `ProviderRegistry.create` passes an isolated `ProviderContext` (`providerId`, child logger, `config`, `events`); factory receives the caller config object; `descriptor.id` must equal the registered `providerId`; factory throw is wrapped in `ProviderError` preserving `cause` | `provider-registry.ts:135-171` | `provider-registry.test.ts` "registers factories and creates adapters with an isolated context", "wraps factory failures and validates adapter descriptors" |
| P-C6 | **Superseded in Wave 02-A by ADR-012 (domain gate); historical Wave 01 behavior:** adapter `contractVersion` is the **required** version and the core build provides `CONTRACT_VERSION`. `1.0.0` accepted; `1.1.0` rejected `ContractError` reason `consumer-ahead` while core is `1.0.0`; `2.0.0` and `0.9.0` rejected reason `major-mismatch`; `"1.0"` rejected reason `invalid-version`; rejected adapters are disposed and no `ProviderCreated` event is emitted | `provider-registry.ts:157-165`, `contract.ts:48-100`, `contracts.md` §2 | `tests/wave-01.1-contracts.test.ts` "enforces the provider contract-version gate: current contracts pass, newer requirements and incompatible majors fail"; `provider-registry.test.ts` "disposes adapters that are rejected after creation" |
| P-C7 | Provider events are `nexus.core.provider.registered` / `nexus.core.provider.created` with payload `{ providerId }`; registered on `register()`, created only after successful `create()` | `events.ts:82-83,105-107`, `provider-registry.ts:114-115,168-169` | `tests/wave-01.1-contracts.test.ts` event test + provider gate test; `provider-registry.test.ts` first test |
| P-C8 | Provider failures use `ProviderError` (`NEXUS_PROVIDER`) with `retryable`, `details` and `cause`; `toJSON()` serializes them | `errors.ts:149-154`, `errors.test.ts` | `tests/wave-01.1-contracts.test.ts` "keeps error codes unique and subclasses consistent with NexusError" |
| P-C9 | `ProviderHealthStatuses` is exactly `["healthy", "degraded", "unavailable"]` | `provider.ts:33` | `tests/wave-01.1-contracts.test.ts` "keeps provider, agent and session string-union surfaces stable" |
| P-C10 | `provider.ts` imports shared primitives only (`config`, `events`, `logger`, `version`), type-only, no `agent` or `session` edge | `provider.ts:1-4`, `dependency-graph.md` §2-3 | `tests/wave-01.1-contracts.test.ts` "keeps provider, agent and session contract imports acyclic and direction-safe" |

### 2.2 Wave 02 requirements (Proposed — derived from review / ADR-009 / R2)

| ID | Requirement | Source | Test to add in Wave 02 |
| --- | --- | --- | --- |
| P-W1 | Model identity: `ModelId`, `ModelRef { providerId, modelId }`, `ModelDescriptor`, `listModels?()`; model ids opaque, provider ids validated against the shared pattern | provider-review G-P1; ADR-009 §2; R2.1 | `listModels` returns descriptors; unknown `ModelRef` rejected with classified error; ModelRef round-trip |
| P-W2 | Model-level capabilities: `contextWindow?`, `maxOutputTokens?`, `inputModalities?`, `outputModalities?`, `streaming?`, `toolCalling?`, `embeddingDimensions?`; unknown fields ignored | provider-review G-P2; forward-compatibility §2 | adapter exposes model descriptor; unknown capability/metadata fields tolerated |
| P-W3 | Invocation boundary: `ProviderMessage`, `ProviderRequest` (`model`, `messages`, `tools?`, `params?`), `ProviderResponse` (`model`, `content`, `toolCalls?`, `finishReason` incl. `tool_calls`, `usage?`, `metadata?`), `ProviderUsage`; optional `ProviderAdapter.invoke?` | provider-review G-P3, G-P8; ADR-009 §2; R2.2-R2.3 | fake adapter implementing only `descriptor` still type-checks; invoke round-trip; tool call/result shape; usage not imported from agent |
| P-W4 | Streaming: `ProviderStreamChunk` union (`text-delta`, `tool-call-delta`, `tool-call`, `usage`, `done`, `error`), optional `stream?()` as `AsyncIterable`; terminal chunk semantics; abort closes iteration | provider-review G-P3; ADR-009; R2.2 | chunk ordering, terminal state, stream abort |
| P-W5 | Timeouts/cancellation: `ProviderInvokeOptions { signal?, timeoutMs?, correlationId? }` enforced by runtime/provider module, not adapter; timeout → `ProviderError` category `timeout`, `retryable: true`; abort → category `cancelled`, `retryable: false` | provider-review G-P4; ADR-009 §2; R2.5 | timeout and abort tests with fake clock/timer-free promise control |
| P-W6 | Error classification: keep single code `NEXUS_PROVIDER`; add `details.category` (`ProviderErrorCategory`) and `retryable` mapping (`rate-limit`/`timeout`/`unavailable` retryable; `authentication`/`permission`/`invalid-request`/`context-length`/`content-filter`/`cancelled` not); no new error codes | provider-review G-P5; ADR-005/009; R1.3 | table-driven category/retryable test; helper (if added) additive; serialization retains category |
| P-W7 | Invocation events `nexus.provider.request.{started,completed,failed}` under `nexus.provider.*` (not `nexus.core.*`) with `{ providerId, modelId, correlationId?, durationMs?, usage?, error? }` | provider-review G-P6; ADR-009 §4; R2.4 | event ordering, correlationId propagation, failure event carries serialized error |
| P-W8 | `PROVIDER_ID_PATTERN` exported from `@nexus/contracts` and consumed by core instead of a local copy | provider-review G-P7; ADR-009 §3; R1.2 | contract exports pattern; core uses it; shared invalid-id cases |
| P-W9 | Shared `capability` / usage primitives extracted with re-exports from `provider.ts`/`agent.ts`; provider never imports agent | provider-review G-P8; R1.1; dependency-graph §3 | no deep imports; old import paths still compile; provider import guard stays green |
| P-W10 | Additive evolution: optional methods only; `provider@1.1.0` updates `ContractRegistry.provider` + `DefaultCompatibilityMatrix`; global `CONTRACT_VERSION` unchanged; gate compares against `ContractRegistry.provider` (domain version) so `provider@1.1.0` adapters are accepted once core ships that domain version | provider-review §4; ADR-009; R2.1-R2.3, R5.1 | matrix/registry update test; domain-version gate test replacing current `consumer-ahead` expectation for `1.1.0`; global `CONTRACT_VERSION` remains `1.0.0` |

### 2.3 Provider tests-vs-contract consistency matrix

| Surface | Doc | Code | Current tests | Status | Wave 02 gap |
| --- | --- | --- | --- | --- | --- |
| Descriptor/fields | `contracts.md` §6 | `provider.ts:24-31` | baseline static guard | Covered | model fields additive |
| Capabilities | `forward-compatibility.md` §3 | `provider.ts:6-16`, `provider-registry.ts:23-87` | `CapabilitySet` tests | Covered | model capability descriptor |
| Id validation | `contracts.md:87` | `provider-registry.ts:21` | registry invalid/duplicate test | Covered (core-local) | export pattern (G-P7) |
| Contract gate | `contracts.md` §2, `forward-compatibility.md` §5 | `provider-registry.ts:157-165` | wave-01.1 gate test + registry test | Covered (current semantics) | domain-version gate; reviewer wording mismatch (see §6) |
| Events | `contracts.md` §4 | `events.ts:82-83` | wave-01.1 event test + registry test | Covered | invocation events (G-P6) |
| Errors | `contracts.md` §3 | `errors.ts:149` | wave-01.1 error test | Covered | classification categories (G-P5) |
| Health/dispose | `provider.ts:50-54` | registry dispose on rejection | dispose-on-reject tested; `healthCheck` not invoked by Wave 01 code | Partial (healthCheck has no runtime caller) | health consumption by runtime |
| Invocation/stream/tools/timeout | reviews | none | none | **Gap** (Wave 02) | P-W1..P-W7 |

## 3. Agent runtime contract

Contract module: `packages/contracts/src/agent.ts`. Wave 01 ships **no runtime implementation** (no `AgentRegistry`, no `AgentError`, no agent events).

### 3.1 Current (Wave 01) contract invariants

| ID | Invariant | Code / doc evidence | Test evidence |
| --- | --- | --- | --- |
| A-C1 | `AgentDescriptor` keeps `id`, `name`, `version`, `capabilities` required and `description?` optional; it intentionally has **no** `contractVersion` in Wave 01 | `agent.ts:4-10`, `agent-contract-review.md` G-A1 | baseline static guard |
| A-C2 | `TokenUsage` keeps `inputTokens?`, `outputTokens?`, `totalTokens?` optional | `agent.ts:12-16` | baseline static guard |
| A-C3 | `FinishReasons` is exactly `["stop", "length", "cancelled", "content_filter", "error", "unknown"]` | `agent.ts:18-20`, `contracts.md:91` | wave-01.1 string-union test |
| A-C4 | `AgentRequest` keeps `input` required and `sessionId?`/`variables?`/`options?` optional; `AgentResponse` keeps `output`, `finishReason` required and `sessionId?`/`usage?`/`metadata?` optional | `agent.ts:22-35` | baseline static guard |
| A-C5 | `AgentRunOptions` keeps `signal?: AbortSignal` and `timeoutMs?: number` optional (type surface only in Wave 01; enforcement is Wave 02) | `agent.ts:37-40` | baseline static guard |
| A-C6 | `AgentAdapter` keeps `descriptor` + required `run(request, options?)` and optional `dispose?`; `AgentContext` keeps `agentId`, `logger` required and `provider?: ProviderDescriptor` optional; `AgentFactory` keeps `agentId` + `create` | `agent.ts:42-60` | baseline static guard |
| A-C7 | `NEXUS_AGENT` is a reserved `ErrorCodes` value; no `AgentError` subclass exists yet. A `NexusError` constructed with code `NEXUS_AGENT` preserves code, `details`, `retryable`, `cause` and serializes `cause` with `NEXUS_UNKNOWN` | `errors.ts:10`, `errors.ts:43-105`, `contracts.md:48` | wave-01.1 error model test |
| A-C8 | No `nexus.agent.*` event types exist in `CoreEventTypes`; only `nexus.core.*` registry/kernel events | `events.ts:68-88` | wave-01.1 core event type test |
| A-C9 | `agent.ts` imports only shared primitives (type-only `Logger`) and `provider.ts` **type-only** (`CapabilityDescriptor`, `ProviderDescriptor`); it must not import `session` as a value; provider/session never import agent | `agent.ts:1-2`, `dependency-graph.md` §2-4 | wave-01.1 import/acyclicity guard |
| A-C10 | `agent@1.0.0` is in `ContractRegistry` and `DefaultCompatibilityMatrix` as `supported`; global `CONTRACT_VERSION` remains `1.0.0` | `contract.ts:32,109-118` | wave-01.1 registry/matrix test |

### 3.2 Wave 02 requirements (Proposed — derived from review / ADR-010 / R4)

| ID | Requirement | Source | Test to add in Wave 02 |
| --- | --- | --- | --- |
| A-W1 | Identity & registry: `AGENT_ID_PATTERN`, optional `AgentDescriptor.contractVersion`, `AgentRegistry` (mirrors provider registry: invalid/duplicate id rejected, capabilities validated, contract mismatch → `ContractError`) | agent-review G-A1; ADR-010 §2; R4.1, R4.4 | registry validation tests; duplicate/malformed id; contract gate; capability validation |
| A-W2 | Run lifecycle: `AgentRunStates` = `["queued", "running", "waiting_for_tool", "completed", "cancelled", "failed"]`; `AgentRun` handle (`id`, `agentId`, `state`, `signal`, `cancel(reason?)`, `result()`, optional `progress?()`); states distinct from kernel/module lifecycle | agent-review G-A6; ADR-010 §2; dependency-graph §5; R4.2 | state transition tests; invalid transitions rejected; cancel transitions; result resolution/rejection |
| A-W3 | Execution context extensions (all optional, existing `provider?: ProviderDescriptor` preserved): `config?`, `events?`, `services?`, `runId`, `sessionId?`, `correlationId?`, provider port `{ providerId, modelId? }` | agent-review G-A3; ADR-010 §2; R4.1 | existing `AgentFactory` implementations compile unchanged; context fields exposed |
| A-W4 | Tool model: `AgentToolDefinition`, `AgentToolCall`, `AgentToolResult`, `ToolPermission` (`allow`/`deny`/`ask`); runtime enforces policy; denied tool → `AgentError` category `tool-denied` | agent-review G-A4; ADR-010 §2; R4.3 | allow/deny/ask policy tests; tool call/result events; denied-tool typed error |
| A-W5 | Structured task I/O: `AgentContentPart` (`text`/`image`/`file`), `AgentTaskInput`/`AgentTaskOutput` additive; existing `input`/`output` strings remain | agent-review G-A5; ADR-010 §2; R4.2 | parts round-trip; tool calls in output; existing request/response still valid |
| A-W6 | Streaming/progress: `AgentRunEvent` (`runId`, `state`, `at`, `delta?`, `toolCall?`, `toolResult?`, `error?`); partial output observable; `createRun?` optional | agent-review G-A6; ADR-010 §2; R4.2 | event order, terminal state, progress iterable |
| A-W7 | Cancellation/timeout/recovery: runtime enforces `signal`/`timeoutMs`; abort → `AgentError` category `cancelled`; timeout → `timeout`; partial output kept in `AgentResponse.metadata`; `finishReason: "cancelled"`; retries driven by `retryable`; resume state lives in session checkpoints | agent-review G-A7; ADR-010 §2; R4.2, R4.5 | timeout/abort tests; partial output retention; retry policy; checkpoint resume integration |
| A-W8 | Error model: `AgentError extends NexusError` code `NEXUS_AGENT` with `details.category` (`invalid-request`, `cancelled`, `timeout`, `tool-denied`, `tool-failed`, `provider-failed`, `max-steps`, `internal`) and `retryable`; no new codes | agent-review G-A8; ADR-005/010; R1.3 | subclass code/name/serialization/cause tests added to `errors.test.ts` or wave-02 suite |
| A-W9 | Events: `nexus.agent.{registered,run.started,run.completed,run.failed,tool.requested,tool.completed}` with `{ agentId, runId, sessionId?, correlationId?, state?, error? }` | agent-review G-A8; ADR-010 §3; R4.4 | namespace/payload tests; correlation propagation; no `nexus.core.*` misuse |
| A-W10 | Direction: provider/session never import agent; agent may type-import provider (and session ids/port one-way, type-only); cross-domain persistence references stay primitive strings | ADR-010 §4; dependency-graph §3 | existing import guard extended with any new agent→session type-only edge |
| A-W11 | Compatibility: `agent@1.1.0` additive; wildcard existing `AgentAdapter` implementations remain valid; global `CONTRACT_VERSION` unchanged; registry + matrix updated | agent-review §4; ADR-010; R5.1 | contract version tests + existing fake adapters |

### 3.3 Agent tests-vs-contract consistency matrix

| Surface | Doc | Code | Current tests | Status | Wave 02 gap |
| --- | --- | --- | --- | --- | --- |
| Descriptor/identity | `contracts.md:89` | `agent.ts:4-10` | static baseline guard | Covered (surface only) | AGENT_ID_PATTERN, contractVersion, AgentRegistry |
| Request/response/finish usage | `contracts.md:89` | `agent.ts:12-35` | baseline + union tests | Covered (surface only) | content parts, task I/O |
| Run options/cancel | `agent.ts:37-40` | type-only | baseline guard | Partial (no enforcement) | runtime timeout/abort semantics |
| Lifecycle/run state | reviews G-A6 | none | none | **Gap** (Wave 02) | A-W2, A-W6 |
| Tool permissions | reviews G-A4 | none | none | **Gap** (Wave 02) | A-W4 |
| Errors | `contracts.md:48` | `errors.ts:10` | reserved-code test | Covered (reserved only) | AgentError (A-W8) |
| Events | reviews G-A8 | none | core event test only | **Gap** (Wave 02) | A-W9 |
| Imports/acyclicity | dependency-graph §2-4 | `agent.ts:1-2` | import guard | Covered | allow type-only agent→session |

## 4. Session manager contract

Contract module: `packages/contracts/src/session.ts`. Wave 01 ships the contract only; no `SessionStore` implementation exists.

### 4.1 Current (Wave 01) contract invariants

| ID | Invariant | Code / doc evidence | Test evidence |
| --- | --- | --- | --- |
| S-C1 | `SessionRoles` is exactly `["system", "user", "assistant", "tool"]` | `session.ts:1-3`, `contracts.md:91` | wave-01.1 string-union test |
| S-C2 | `SessionDescriptor` keeps `id`, `createdAt`, `updatedAt`, `metadata` required and `title?`, `agentId?`, `providerId?` optional | `session.ts:5-13` | baseline static guard |
| S-C3 | `SessionMessage` keeps `id`, `sessionId`, `role`, `content`, `createdAt` required and `metadata?` optional | `session.ts:15-22` | baseline static guard |
| S-C4 | `CreateSessionInput` keeps all fields optional; `AppendMessageInput` keeps `role`, `content` required and `metadata?` optional | `session.ts:24-36` | baseline static guard |
| S-C5 | `SessionStore` keeps exactly the six required methods `create`, `get`, `list`, `appendMessage`, `messages`, `delete` with their documented signatures; adding required methods would be a major change | `session.ts:42-49`, `contracts.md:91`, `session-review` section 4 | baseline static guard |
| S-C6 | `NEXUS_SESSION` is a reserved `ErrorCodes` value; no `SessionError` subclass exists yet; `NexusError` with code `NEXUS_SESSION` preserves code/details/retryable/cause and serializes | `errors.ts:11`, `errors.ts:43-105`, `contracts.md:48` | wave-01.1 error model test |
| S-C7 | No `nexus.session.*` event types exist in `CoreEventTypes` | `events.ts:68-88` | wave-01.1 core event type test |
| S-C8 | `session.ts` has no domain imports (no `provider`/`agent`); its current import list is empty (zero coupling) | `session.ts:1`, `session-review` section 1, `dependency-graph` section 2 | wave-01.1 import/acyclicity guard |
| S-C9 | `session@1.0.0` is in `ContractRegistry` and `DefaultCompatibilityMatrix` as `supported` | `contract.ts:33,109-118` | wave-01.1 registry/matrix test |
| S-C10 | `SessionDescriptor.agentId`/`providerId` are primitive strings, never imported domain types | `session.ts:8-9`, `ADR-011` section 5 | baseline static guard + import guard |

### 4.2 Wave 02 requirements (Proposed — derived from review / ADR-011 / R3)

| ID | Requirement | Source | Test to add in Wave 02 |
| --- | --- | --- | --- |
| S-W1 | Descriptor extensions (optional): `workspaceId?`, `status?` (`SessionStatuses = ["active", "archived", "deleted"]`), `contractVersion?`, `revision?` | session-review G-S1; ADR-011 §2; R3.1 | existing fakes compile; extension fields accepted; status union test |
| S-W2 | Message extensions (optional): `sequence?`, `correlationId?`, `causationId?`, `runId?`, `toolCallId?`, `toolName?`, `parts?` (`SessionContentPart`), `idempotencyKey?` | session-review G-S2/G-S7/G-S8; ADR-011 §2; R3.1 | field presence; tool-role correlation; parts |
| S-W3 | Ordering/idempotency: per-session monotonic `sequence` assigned by store; ordering by `sequence` (not `createdAt`); same `idempotencyKey` does not duplicate | session-review G-S7; R3.3 | monotonic sequence under sequential appends; duplicate key returns existing/does not append |
| S-W4 | Lifecycle: `updateStatus?(sessionId, status)`; `active → archived → deleted`; hard/soft delete semantics; `SessionStatus` exposed | session-review G-S1; R3.3 | status transitions; deleted session access behaviour |
| S-W5 | Checkpoints: `SessionCheckpoint { id, sessionId, upToSequence, createdAt, state, label?, metadata? }`; `SessionCheckpointStore` (`checkpoint`, `latestCheckpoint`, `restore`); restore consistency; atomic append/checkpoint via `Database.transaction` | session-review G-S3/G-S4; ADR-011 §2; R3.2, R3.5 | checkpoint/restore round-trip; latest checkpoint; snapshot boundary `upToSequence`; failure rollback |
| S-W6 | Resume/cursor: `SessionResumable` (`messagesAfter(sessionId, afterSequence, limit?)`, `resume(sessionId, { maxMessages? })`); `MessagePage` (`nextSequence` absent when exhausted); `ResumeView` (`descriptor`, `messages`, `checkpoint?`, `lastSequence`); resume never crosses sessions | session-review G-S5; ADR-011 §2; R3.2 | cursor pagination; bounded window; resume after checkpoint; cross-session rejection |
| S-W7 | Correlation/events: messages link to run/event via `correlationId`/`causationId`/`runId`; `nexus.session.{created,updated,message.appended,checkpoint.created,resumed,deleted}` with `{ sessionId, workspaceId?, agentId?, sequence?, revision?, correlationId?, error? }` | session-review G-S2; ADR-011 §4; R3.3 | event namespace/payload/order/correlation tests |
| S-W8 | Multi-session isolation: `SessionListFilter` (`workspaceId?`, `agentId?`, `providerId?`, `status?`, `limit?`, `offset?`) and `listFiltered?`; workspace-scoped operations; cross-workspace `get`/`messages` returns `NotFoundError` (not `ConflictError`); resume isolated | session-review G-S6; ADR-011 §2; R3.4 | cross-workspace access tests; filter tests; concurrent session isolation |
| S-W9 | Optimistic concurrency: `revision` incremented per mutation; `appendMessageIfRevision?(sessionId, input, expectedRevision)` rejects mismatch with `SessionError` category `revision-mismatch` | session-review G-S6; ADR-011 §2; R3.4 | stale revision rejection; successful append increments revision; no lost updates |
| S-W10 | Error model: `SessionError extends NexusError` code `NEXUS_SESSION` with `details.category` (`not-found`, `conflict`, `revision-mismatch`, `corrupt-state`, `checkpoint-failed`, `store-unavailable`, `internal`) and `retryable` | session-review G-S9; ADR-005/011; R1.3 | subclass code/name/serialization/cause tests |
| S-W11 | Store contract gate: optional `SessionDescriptor.contractVersion` checked at store creation against `ContractRegistry.session` (not global `CONTRACT_VERSION`); major mismatch/consumer-ahead → `ContractError` | session-review G-S9, §4; ADR-011 §2 | gate tests mirroring provider gate with domain version |
| S-W12 | Persistence: in-memory reference `SessionStore` for tests + SQLite-backed store as a `NexusModule` over `Database`; core never imports `SqliteDatabase`; migration tests | session-review §4, §5; ADR-011 Consequences; R3.3, R3.5 | in-memory store contract suite; SQLite persistence/restart tests; boundary lint |
| S-W13 | Additive evolution: `session@1.1.0`; new store methods optional or separate capability interfaces (`SessionResumable`, `SessionCheckpointStore`); promoting to required is major `2.0.0`; `session` imports shared primitives only, never provider/agent | session-review §4; ADR-011 §2-3; R3.1-R3.2, R5.1 | existing `SessionStore` fake compiles; import guard stays green; version matrix |

### 4.3 Session tests-vs-contract consistency matrix

| Surface | Doc | Code | Current tests | Status | Wave 02 gap |
| --- | --- | --- | --- | --- | --- |
| Roles/descriptor/message/inputs | `contracts.md:91` | `session.ts:1-36` | baseline + union tests | Covered (surface only) | extension fields |
| SessionStore method set | `contracts.md:91`, `session-review` section 1 | `session.ts:42-49` | baseline static guard | Covered (surface only) | optional/capability interfaces |
| Errors | `contracts.md:48` | `errors.ts:11` | reserved-code test | Covered (reserved only) | SessionError categories |
| Imports | dependency-graph §2 | `session.ts` (none) | import guard | Covered | shared-only type imports allowed |
| Store behaviour (CRUD, ordering, persistence) | reviews | none | none | **Gap** (Wave 02) | S-W1..S-W4, S-W12 |
| Correlation/events | reviews G-S2 | none | none | **Gap** (Wave 02) | S-W7 |
| Checkpoints/resume | reviews G-S4/G-S5 | none | none | **Gap** (Wave 02) | S-W5, S-W6 |
| Isolation/concurrency | reviews G-S6 | none | none | **Gap** (Wave 02) | S-W8, S-W9 |
| Contract-version gate | reviews G-S9 | none | none | **Gap** (Wave 02) | S-W11 |

## 5. Cross-cutting contract invariants

| ID | Invariant | Code / doc evidence | Test evidence |
| --- | --- | --- | --- |
| X-C1 | `NEXUS_VERSION === "0.1.0"`; `CONTRACT_VERSION === "1.0.0"`; `CONTRACT_VERSION === ContractRegistry.core`; every `ContractRegistry` version is SemVer and has exactly one `DefaultCompatibilityMatrix` entry with status `supported` (baseline) and `isSupportedVersion === true`; matrix entries unique | `version.ts:1-2`, `contract.ts:26-36,109-118` | `tests/wave-01.1-contracts.test.ts` "keeps CONTRACT_VERSION and ContractRegistry aligned with the compatibility matrix" |
| X-C2 | Compatibility semantics: same major and provided >= required → `ok`; major mismatch → `major-mismatch`; provided < required → `consumer-ahead`; malformed → `invalid-version`; `assertContractCompatible` throws `ContractError` with `details { contract, compatible, reason, requiredVersion, providedVersion }` | `contract.ts:48-100`, `version.ts:40-45` | wave-01.1 registry test (same test) |
| X-C3 | `ErrorCodes` values are unique `NEXUS_*` strings; `ValidationError`, `NotFoundError`, `ConflictError`, `LifecycleError`, `ConfigError`, `ModuleError`, `ProviderError`, `WorkspaceError`, `DatabaseError`, `MigrationError`, `ContractError`, `DependencyError` each extend `NexusError`, expose matching `name`/`code` and preserve `details`/`retryable`; `toJSON()` round-trips | `errors.ts:1-190` | wave-01.1 error model test + `packages/contracts/test/errors.test.ts` |
| X-C4 | `CoreEventTypes` values are unique `nexus.core.*` names and the 17 Wave 01 values stay stable (kernel, module, provider, workspace) | `events.ts:68-86`, `contracts.md` §4 | wave-01.1 event test |
| X-C5 | `eventMatches` supports exact, single-segment `*`, prefix `**` and `*`/`**` wildcards as documented | `events.ts:55-66`, `contracts.md` §4 | wave-01.1 event test + `contracts.test.ts` |
| X-C6 | Event envelope has `id` (UUID), `type`, `source` (default `nexus.core`), `timestamp` (ISO 8601), `contractVersion` (default `CONTRACT_VERSION`), `payload`, and omits `correlationId`/`causationId` unless supplied | `events.ts:4-13`, `packages/core/src/event-bus.ts:68-85` | wave-01.1 event test + `event-bus.test.ts` |
| X-C7 | Contract domain modules are acyclic: provider → shared only; session → shared only (currently no imports); agent → provider type-only (and optionally session type-only); all relative imports use `.js` and stay flat within `packages/contracts/src` | `dependency-graph.md` §2-4; ADR-009/010/011 | wave-01.1 import guard |
| X-C8 | Baseline contract interfaces are additive-only: no Wave 01 member removed, renamed, changed from property to method, or required↔optional flipped | `contracts.md` §6; reviews §1 | wave-01.1 baseline static guard |
| X-C9 | Reserved codes `NEXUS_AGENT` / `NEXUS_SESSION` remain usable via `NexusError` until additive `AgentError`/`SessionError` subclasses ship; no existing code/category is removed | `contracts.md:48`; ADR-005; ADR-009/010/011 | wave-01.1 error model test |
| X-C10 | Package boundary stays `contracts <- infrastructure <- core <- cli`; no runtime deps; root and package tests run under `npm test` | `AGENTS.md` hard rules 1-3, 10; `.github/workflows/ci.yml` | `tests/foundation.test.ts` boundaries test + `scripts/lint.mjs` |

## 6. Documented-vs-actual gaps found while writing this spec (defects)

1. **Provider gate wording is reversed in the review.** `provider-contract-review.md:192` says an adapter
   built to `1.1.0` "remains compatible with required `1.0.0`"; `provider-registry.ts:159` actually calls
   `assertContractCompatible(contract, adapter.descriptor.contractVersion, CONTRACT_VERSION)`, i.e. the
   adapter version is the **required** side and the core build provides `CONTRACT_VERSION`. A `1.1.0`
   adapter is therefore rejected with `consumer-ahead` while core is `1.0.0` (proved by
   `tests/wave-01.1-contracts.test.ts` provider gate test). ADR-009's plan to keep global
   `CONTRACT_VERSION` at `1.0.0` while shipping `provider@1.1.0` requires the gate to compare against
   `ContractRegistry.provider` (domain version) in Wave 02 — otherwise `1.1.0` adapters cannot be created.
2. **Line references drifted** in `docs/architecture/reviews/*.md` (e.g. `provider-contract-review.md:23,24,25,44,190,192`,
   `agent-contract-review.md:5,23,53,181,191`, `session-contract-review.md:5,20,54,171,182`,
   `reviews/README.md:71,73`). Examples: `NEXUS_AGENT`/`NEXUS_SESSION` are at `errors.ts:10-11` not `8-9`;
   gate at `provider-registry.ts:159` not `158`; `create` at `:135` not `146`; `PROVIDER_ID_PATTERN` at `:21` not `:19`;
   events at `events.ts:82-83` not `81-82`; `DefaultCompatibilityMatrix` at `contract.ts:109` not `115`.
3. **`docs/architecture/workspace-security.md:132` is corrupted** (`listFiles` followed by `NaN`) — content
   lost in the `listFiles` operation bullet.
4. **Root acceptance tests are not typechecked.** `tsconfig.tests.json:9` includes only
   `packages/*/test/**/*.ts`; `tests/**/*.test.ts` execute via Node type stripping, so `npm run typecheck`
   does not catch type errors in root suites.
5. **Health-check surface has no runtime caller.** `ProviderAdapter.healthCheck?` is in the contract
   (`provider.ts:52`) but Wave 01 core never invokes it; only `dispose` is exercised (on rejected adapters).

## 7. Wave 02 entry checklist for contract tests

1. Keep `tests/wave-01.1-contracts.test.ts` green while adding `1.1.0` surfaces: update baseline static
   guards only when adding optional members (never remove a Wave 01 expectation).
2. For every new type/field in ADR-009/010/011: add one test that asserts its shape/value and one
   behavioural test (fake adapter/store) in the same change.
3. Update `ContractRegistry.<domain>` and `DefaultCompatibilityMatrix` together; `CONTRACT_VERSION` stays
   `1.0.0`. Update the registry/matrix test's required-version table for the three domains.
4. Replace the provider gate `1.1.0 → consumer-ahead` expectation with the domain-version gate test
   (required = `ContractRegistry.provider`) and keep `2.0.0 → major-mismatch`.
5. Keep the import guard (`X-C7`) green as `agent → session` type-only or shared `capability/usage`
   modules are added.
6. Add the `AgentError`/`SessionError` subclass rows to the error-model test when they land.
7. Map every new test in `docs/architecture/contracts.md` section 9 and keep this document's matrices current.

## 8. Coverage gaps not filled in Wave 01.1

- No behavioural tests for provider invocation/streaming/tools/timeouts (no implementation yet).
- No agent run/state/permission tests (no implementation yet).
- No session store behaviour, checkpoint/resume/isolation tests (no concrete store yet).
- No property-based/fuzz tests for contract validators; no cross-platform CI matrix (Ubuntu CI
  configured, Windows executed locally).
- No runtime test for `ProviderAdapter.healthCheck()` (no caller in Wave 01).
