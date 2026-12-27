# Contracts

**Status:** Wave 01 baseline (v0.1) + Wave 02-A domain contract versions
**Owner:** Architect
**Source of truth:** `packages/contracts/src`

## 1. Contract registry

| Contract | Version | Source module | Scope |
| --- | --- | --- | --- |
| `core` | 1.0.0 | `version.ts`, `contract.ts` (`ContractRegistry`) | SemVer helpers, compatibility evaluation |
| `events` | 1.0.0 | `events.ts` | Event envelope, patterns, core event types and payloads |
| `config` | 1.0.0 | `config.ts` | `ReadonlyConfig`, `ConfigSnapshot`, `ConfigSectionDefinition`, validation results |
| `module` | 1.0.0 | `module.ts` | `ModuleDescriptor`, `ModuleContext`, `NexusModule`, module states |
| `provider` | 1.1.0 | `provider.ts` | Provider, capability, health and factory/adapter contracts |
| `agent` | 1.1.0 | `agent.ts` | Agent descriptor, request/response, adapter/factory contracts |
| `session` | 1.1.0 | `session.ts` | Session descriptor, message, store contract |
| `workspace` | 1.0.0 | `contract.ts` + `packages/core/src/workspace.ts` | Workspace manifest (`1.0.0`) and file semantics |

`ContractRegistry` holds the versions shipped by this build. `DefaultCompatibilityMatrix` lists their status (`supported`). Wave 02-A sets the domain contracts `provider`, `agent` and `session` to `1.1.0` (additive); their `1.0.0` entries remain `supported`, and the global `CONTRACT_VERSION` stays `1.0.0`. See [contract-versioning.md](./contract-versioning.md) and [ADR-012](./adr/ADR-012-domain-contract-version-registry.md).

## 2. Versioning rules

- Semantic version `MAJOR.MINOR.PATCH` (`isSemVer`, `parseSemVer`, `compareSemVer`).
- Compatibility rule (`isVersionCompatible` / `evaluateCompatibility`): major versions must match and the provided version must be >= the required version. Reasons: `ok`, `major-mismatch`, `consumer-ahead`, `invalid-version`.
- `assertContractCompatible(contract, requiredVersion, providedVersion)` throws `ContractError` (`NEXUS_CONTRACT`) with structured details (unchanged behavior).
- Domain compatibility (`evaluateDomainCompatibility` / `assertDomainContractCompatible` in `contract.ts`): a provided version for `provider | agent | session` is compared with the host's `ContractRegistry.<domain>` and the lowest non-removed matrix version for that domain. Reasons: `ok`, `invalid-version`, `provider-behind`, `major-mismatch`, `consumer-ahead`, `unsupported`. `DomainContractRegistry` holds the domain matrix entries (seeded from `ContractRegistry` + `DefaultCompatibilityMatrix`; duplicate `domain@version` registration throws `ContractError`). See [contract-versioning.md](./contract-versioning.md).
- Adding optional fields, new events, new error codes or new optional capabilities is a **minor** change. Renaming/removing fields, changing payload semantics, tightening validation or removing events is a **major** change.
- The contract version an adapter was built against is `ProviderDescriptor.contractVersion` for providers and `NexusEvent.contractVersion` for events. Core checks provider contract versions at creation time (`ProviderRegistry.create`) against the provider domain version (`ContractRegistry.provider`, `1.1.0`) via `assertDomainContractCompatible("provider", ...)`; module contract versions at registration (`NexusKernel.register`) and event envelopes continue to use the global `CONTRACT_VERSION` (`1.0.0`).

## 3. Error model

All errors extend `NexusError` (`packages/contracts/src/errors.ts`) and carry a stable `code`, optional `details`, optional `moduleId`, `retryable`, and `cause`. `toNexusError(value, fallbackCode)` normalizes unknown thrown values; `toJSON()` produces `SerializedNexusError` used by logs, diagnostics and events.

| Class | Code | Raised when |
| --- | --- | --- |
| `ValidationError` | `NEXUS_VALIDATION` | Input shape/value is invalid |
| `NotFoundError` | `NEXUS_NOT_FOUND` | A requested module/workspace/provider/service/file does not exist |
| `ConflictError` | `NEXUS_CONFLICT` | Duplicate module/service/provider/workspace/capability, duplicate create |
| `LifecycleError` | `NEXUS_LIFECYCLE` | Invalid kernel/module state transition or phase guard |
| `ConfigError` | `NEXUS_CONFIG` | Missing required key, invalid section, bad config file/version/migration |
| `ModuleError` | `NEXUS_MODULE` | Missing dependency, module phase failure, invalid module registration |
| `ProviderError` | `NEXUS_PROVIDER` | Provider factory failure, missing capability, adapter mismatch |
| `WorkspaceError` | `NEXUS_WORKSPACE` | Invalid manifest, path escape, file I/O failure |
| `DatabaseError` | `NEXUS_DATABASE` | Driver failure, closed connection, nested transaction |
| `MigrationError` | `NEXUS_MIGRATION` | Invalid/duplicate migration, checksum mismatch, failing up/down |
| `ContractError` | `NEXUS_CONTRACT` | Incompatible contract version, invalid contract definition |
| `DependencyError` | `NEXUS_DEPENDENCY` | Reserved for dependency resolution failures |
| `AgentError` | `NEXUS_AGENT` | Agent run transition/cancellation/timeout/failure/tool denial (`details.category`: `invalid-transition`, `cancelled`, `timeout`, `agent-failed`, `tool-denied`) |
| `SessionError` | `NEXUS_SESSION` | Session lifecycle/store/checkpoint/resume failures (`details.category`: `invalid-transition`, `invalid-session`, `not-found`, `deleted`, `conflict`, `invalid-checkpoint`, `invalid-message`, `invalid-options`, `persistence-failed`) |
| — (base) | `NEXUS_UNKNOWN`, `NEXUS_EVENT` | Normalization fallback, event bus errors |

`AgentError` and `SessionError` are additive subclasses over the already-reserved `NEXUS_AGENT` / `NEXUS_SESSION` codes (Wave 02-A, ADR-014 / ADR-015); no new error codes were added.

## 4. Events

Envelope (`NexusEvent<T>`): `id` (UUID), `type`, `source`, `timestamp` (ISO 8601), `contractVersion` (`SemVer`), `payload`, optional `correlationId`, `causationId`.

Patterns (`eventMatches`): exact (`a.b.c`), single-segment wildcard (`a.b.*`), prefix wildcard (`a.b.**`), any (`*`, `**`). `NexusEventMap` is the declaration-merging extension point for typed maps.

Core events (`CoreEventTypes`):

| Type | Payload | Emitted by |
| --- | --- | --- |
| `nexus.core.kernel.initializing` / `.initialized` | `KernelEventPayload` | kernel `initialize()` |
| `nexus.core.kernel.starting` / `.started` | `KernelEventPayload` | kernel `start()` |
| `nexus.core.kernel.stopping` / `.stopped` | `KernelEventPayload` | kernel `stop()` (stopping before modules, stopped after) |
| `nexus.core.kernel.failed` | `KernelEventPayload` + `error` | init/start failure |
| `nexus.core.module.registered` | `ModuleEventPayload` | kernel `register()` |
| `nexus.core.module.initialized` | `ModuleEventPayload` + `durationMs` | after module `init` |
| `nexus.core.module.started` | `ModuleEventPayload` + `durationMs` | after module `start` |
| `nexus.core.module.stopping` | `ModuleEventPayload` + `phase: "stop"` | before module `stop` |
| `nexus.core.module.stopped` | `ModuleEventPayload` | after module `stop`/`dispose` |
| `nexus.core.module.failed` | `ModuleEventPayload` + `phase` + `error` | module phase failure |
| `nexus.core.provider.registered` / `.created` | `ProviderEventPayload` | `ProviderRegistry` |
| `nexus.core.workspace.created` / `.opened` | `WorkspaceEventPayload` | `WorkspaceService` |

Runtime domain events (Wave 02-D, ADR-022, emitted only when the runtime/bridge is given an `EventPublisher`; handler failures are isolated and never break the operation):

| Type | Payload | Emitted by |
| --- | --- | --- |
| `nexus.provider.request.started` / `.completed` / `.failed` | `ProviderRequestStartedEventPayload` / `ProviderRequestCompletedEventPayload` / `ProviderRequestFailedEventPayload` | `ProviderRuntime` `invoke`/`stream` |
| `nexus.agent.run.started` / `.succeeded` / `.failed` / `.cancelled` | `AgentRunStartedEventPayload` / `AgentRunSucceededEventPayload` / `AgentRunFailedEventPayload` / `AgentRunCancelledEventPayload` | `AgentRuntime` run handle |
| `nexus.session.created` / `.archived` / `.message.appended` / `.checkpoint.saved` / `.resumed` | `SessionCreatedEventPayload` / `SessionArchivedEventPayload` / `SessionMessageAppendedEventPayload` / `SessionCheckpointSavedEventPayload` / `SessionResumedEventPayload` | `AgentSessionBridge` (and stores that emit) |

`ModuleEventPayload.phase` is `"init" | "start" | "stop" | "dispose"` (optional). Payload additions are minor changes.

## 5. Module contract

- `ModuleDescriptor`: `id`, `version`, optional `description`, `dependencies`, `provides`, `contractVersion`.
- `ModuleContext`: `moduleId`, `logger`, `config`, `events`, `services`, `diagnostics`, `metrics`.
- `NexusModule`: `descriptor` + optional `init`, `start`, `stop`, `dispose`.
- States: `registered -> initializing -> initialized -> starting -> active -> stopping -> stopped`, plus `failed`. Failed modules can transition to `stopping`/`stopped` during shutdown.
- Service keys use `nexus.<domain>.<name>`. Wave 01 reserves `nexus.core.*`: `kernel`, `config`, `events`, `diagnostics`, `metrics`, `modules`, `workspaces`, `providers`, `providerRuntime`, `sessions`.

## 6. Provider, agent and session contracts

**Provider** (`provider.ts`): `ProviderDescriptor` (`id`, `name`, `version`, `contractVersion`, `capabilities`, optional `deprecated`), `ProviderFactory.create(config, context)`, `ProviderAdapter` (`descriptor`, optional `healthCheck`, `dispose`), `ProviderContext` (`providerId`, `logger`, `config`, `events`), `ProviderHealth` (`healthy | degraded | unavailable`), `CapabilityDescriptor` (`id`, `version`, optional `optional`). Capability ids are dot-separated domain names (e.g. `chat.completion`, `tools`, `embed`). Provider ids match `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`.

**Provider invocation additions** (additive, `provider@1.1.0`; see [ADR-013](./adr/ADR-013-provider-runtime-contract-foundation.md)): `ModelId`, `ModelRef` (`providerId`, `modelId`, optional `variant`), `ModelCapabilityDescriptor`, `ModelMetadata`, `ProviderContentPart` (`text` | `image` | `file`), `ProviderMessageRole`/`ProviderMessageRoles`, `ProviderMessage`, `ToolDefinition`, `ToolCall`, `ToolCallResult`, `ProviderTokenUsage` (provider-owned; not imported from `agent.ts`), `ProviderRequest`, `ProviderResponse`, `ProviderFinishReason`/`ProviderFinishReasons`, `ProviderStreamEvent` (`start` | `delta` | `tool-call` | `done` | `error`), `ProviderInvokeOptions` (`signal`, `timeoutMs`, `metadata`), `ProviderErrorCategory`/`ProviderErrorCategories`. `ProviderAdapter` gains optional `invoke(request, options?)`, `stream(request, options?)` and `listModels(options?)`; existing adapters stay valid. Errors keep the single `NEXUS_PROVIDER` code and classify through `details.category` (`invalid-request`, `auth`, `rate-limit`, `timeout`, `cancelled`, `context-length`, `unavailable`, `provider-failed`) plus `retryable`. Core ships the minimal runtime skeleton in `packages/core/src/provider-runtime.ts`: `validateProviderRequest(request)` (throws `ProviderError` category `invalid-request` with `details.issues`), `invokeProvider(adapter, request, options?)` and `collectProviderStream(adapter, request, options?)` (timeout -> `timeout`, abort -> `cancelled`, adapter failure -> `provider-failed` with `cause`; missing optional method -> `invalid-request`; stream `error` events -> `ProviderError`). `Provider` never imports `Agent` or `Session`.

Kernel composition (Wave 02-C, ADR-019): `NexusKernel` constructs a kernel-owned `ProviderRuntime` (`kernel.providerRuntime`, registry = `kernel.providers`) and disposes it on `stop()` after modules stop/dispose and before the `stopped` transition (dispose errors join the existing aggregate `NEXUS_LIFECYCLE` error path). `createKernelComposition(options?)` (or `new NexusKernel({ providerRuntime: true })`) also publishes it under the service key `nexus.core.providerRuntime`; `getProviderRuntime(kernel)` returns the published instance or the kernel-owned runtime. `createProviderRuntimeModule` remains an optional explicit module (not auto-registered). Wave 02-B adds the `ProviderRuntime` service (`@nexus/core`, ADR-016): model catalog (`refreshModels`/`listModels`/`resolveModel`/`requireModel`), adapter lifecycle (`createAdapter`/`disposeAdapter`/`disposeAll`, requires an adapter before dispatch, re-creation disposes the old adapter), dispatch (`invoke`/`stream` enforce `chat.completion` when the adapter declares capabilities and reject unlisted models once the catalog is non-empty; delegate to `invokeProvider`/`collectProviderStream`), optional metrics/diagnostics/logger hooks, and the optional `createProviderRuntimeModule(runtime)` wrapper (`nexus.core.provider-runtime`, service key `nexus.core.providerRuntime`).

**Agent** (`agent.ts`): `AgentDescriptor` (`id`, `name`, `version`, `capabilities`, optional `contractVersion`), `AgentRequest` (`input`, optional `sessionId`, `variables`, `options`), `AgentResponse` (`output`, `finishReason`, optional `sessionId`, `usage`, `metadata`), `AgentRunOptions` (`signal`, `timeoutMs`), `AgentFactory.create(config, context)`, `AgentAdapter.run(request, options)` and optional `dispose`. `FinishReason` = `stop | length | cancelled | content_filter | error | unknown`.

Agent runtime additions (Wave 02-A, additive, ADR-014): `AgentStates` / `AgentState` = `created | running | succeeded | failed | cancelled`; `ToolPermissions` / `ToolPermission` = `allow | deny | ask`; `AgentToolSpec` (`name`, `permission`, optional `description`); `AgentTaskInput` (`task`, optional `variables`, `tools`, `metadata`); `AgentTaskOutput` (`output`, `finishReason`, optional `usage`, `metadata`); `AgentExecutionContext` (`runId`, `agentId`, optional `sessionId`, `signal`, `services`, `metadata`); `AgentRunHandle` (`runId`, `state()`, `cancel(reason?)`, `result()`); reserved event names `AgentEventTypes` = `nexus.agent.run.started | run.succeeded | run.failed | run.cancelled`. Runtime skeleton (`@nexus/core`): `AgentStateTransitions`, `isAgentState`, `assertAgentTransition(from, to)`, `AgentStateMachine`, `AgentRunController`, `createAgentRun(adapter, request, options?)`. Allowed run transitions: `created -> running | cancelled`, `running -> succeeded | failed | cancelled`; `succeeded`/`failed`/`cancelled` are terminal. Invalid transitions throw `AgentError` (`details { from, to, category: "invalid-transition" }`). The runtime enforces `timeoutMs` and `signal`; cancellation/timeout map to `AgentError` category `cancelled`/`timeout`, adapter failures and invalid responses map to `failed` with category `agent-failed` (cause preserved). The agent runtime does not manage provider lifecycle. Wave 02-D (ADR-022): when `events` is supplied, `AgentRuntime` emits `nexus.agent.run.started` plus exactly one terminal event (`run.succeeded`/`run.failed`/`run.cancelled`); `ProviderRuntime` emits `nexus.provider.request.{started,completed,failed}` with `requestId` and correlation/run id taken from `options.metadata`; `AgentSessionBridge` (`beginRun`/`checkpoint`/`resume`/`archive`/`restore`) records session messages/checkpoints and emits the matching `nexus.session.*` events.

Wave 02-C hardening (ADR-020): `AgentRuntime.run` owns the per-run adapter created via `AgentRegistry.create` and disposes it exactly once before `handle.result()` settles (a dispose failure is logged via the injected logger and never masks the run outcome); `AgentTaskInput.metadata` is merged into `AgentExecutionContext.metadata` (`{ ...task.metadata, ...options.context?.metadata }`, explicit context wins) and exposed as `AgentRequest.options.metadata` when present; `AgentErrorCategories` / `AgentErrorCategory` export the allowed `AgentError` categories ("invalid-transition" | "cancelled" | "timeout" | "agent-failed" | "tool-denied").

Agent runtime service additions (Wave 02-B, additive, ADR-017): `AgentProviderPort` (structural `invoke(request, options?)` and optional `stream(request, options?)`; one-way Agent -> Provider direction), `AgentToolDecision` = `allowed | denied | needs-approval`, `AgentToolPolicy` (`evaluate(spec)`), and optional `AgentRunOptions.context?: AgentExecutionContext` / `AgentRunOptions.provider?: AgentProviderPort`. Core (`@nexus/core`) adds: `AGENT_ID_PATTERN` = `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/`; `AgentRegistry` (`registerFactory(factory, { replace? })` -> `ValidationError` for invalid ids / `ConflictError` for duplicates, `unregister`, `has`, `get`, `list`, `create(agentId, config?, context?)` -> `NotFoundError` when missing, factory failure wrapped in `AgentError` category `agent-failed`, descriptor id must equal the registered id, optional descriptor `contractVersion` gated by `assertDomainContractCompatible("agent", ...)` (`ContractError`), absent `contractVersion` accepted, rejected adapter disposed); `evaluateToolPermission(spec)` (`allow -> allowed`, `deny -> denied`, `ask -> needs-approval`), `DefaultAgentToolPolicy`, `assertToolAllowed(spec)` (throws `AgentError` `details { category: "tool-denied", tool, decision }` unless `allowed`; `needs-approval` is never auto-executed); `AgentRuntime` (`{ registry, provider?, logger?, events? }`) with async `run(agentId, task, options?): Promise<AgentRunHandle>`: validates task/tools (denied/ask reject with `tool-denied` before adapter creation), builds `AgentRequest` (`input`, `sessionId`, `variables`, `options: { tools }`), creates the adapter via the registry, delegates to `createAgentRun` with a runtime-owned `runId`, and fills `AgentRunOptions.context` (`runId`, `agentId`, `sessionId`, `signal`, `metadata`, `services.provider`) plus `AgentRunOptions.provider`; the controller overrides `context.runId`/`context.signal` with the canonical run values. `AgentRuntime.events` emits `nexus.agent.run.started` plus one terminal run event (Wave 02-D, ADR-022). The runtime never creates, owns or disposes providers.

**Session** (`session.ts`): `SessionDescriptor` (`id`, optional `title`/`agentId`/`providerId`, timestamps, `metadata`, optional `status`), `SessionMessage` (`id`, `sessionId`, `role`, `content`, `createdAt`, optional `metadata`, optional `sequence`/`runId`/`correlationId`/`causationId`/`eventId`), `SessionStore` (`create`, `get`, `list`, `appendMessage`, `messages`, `delete`). `SessionRole` = `system | user | assistant | tool`. `AppendMessageInput` also accepts optional `runId`/`correlationId`/`causationId`/`eventId` copied onto the stored message.

Session runtime additions (Wave 02-A, additive, ADR-015): `SessionStatuses` / `SessionStatus` = `active | archived | deleted` (absent `SessionDescriptor.status` is treated as `active`); `SessionCheckpoint` (`id`, `sessionId`, `sequence`, `createdAt`, `state`, optional `metadata`); `ResumeOptions` (`checkpointId?`, `fromSequence?`); `ResumeResult` (`session`, optional `checkpoint`, `messages`, `nextSequence`); optional `SessionStore` methods `listCheckpoints?(sessionId)`, `saveCheckpoint?(checkpoint)`, `resume?(sessionId, options?)` (the six baseline methods stay required); reserved event names `SessionEventTypes` = `nexus.session.created | archived | message.appended | checkpoint.saved | resumed`. Runtime skeleton (`@nexus/core`): `SessionStateTransitions`, `isSessionStatus`, `assertSessionTransition(from, to)`, `SessionStateMachine`, `InMemorySessionStore`. Allowed session transitions: `active <-> archived`, `active|archived -> deleted`; `deleted` is terminal. Invalid transitions throw `SessionError` (`details { from, to, category: "invalid-transition" }`). `InMemorySessionStore`: `create` generates a UUID when no id is supplied and starts `active`; an explicitly supplied empty `id` is rejected with `SessionError` category `invalid-session`; `list` returns non-deleted sessions (active/archived) in insertion order; `get` returns any stored descriptor including deleted; `delete` soft-deletes and returns `true` only for a live session; `archive`/`restore` move between `active` and `archived`; `appendMessage` assigns a per-session sequence starting at 1 and stores correlation fields; `messages` is ordered by `sequence`; missing sessions reject with `SessionError` category `not-found`, deleted sessions with category `deleted` for `appendMessage`/`messages`/`saveCheckpoint`/`listCheckpoints`/`resume`/`archive`/`restore`. `saveCheckpoint` requires a live session, non-empty unique per-session id, plain-object `state`, and a non-negative integer `sequence` that is non-decreasing per session. `resume` selects the checkpoint by `checkpointId` or the latest by `sequence`, returns messages with `sequence > cursor` (`cursor` = checkpoint sequence, or `fromSequence` when given) and `nextSequence` (the next sequence to assign). Descriptors, messages and checkpoints are deep-cloned on write and read; sessions are fully isolated (messages, checkpoints, sequences). Session does not depend on concrete agent/provider implementations. Wave 02-D (ADR-021): `createSessionStoreModule` registers the SQLite session store under the service key `nexus.core.sessions`; `createKernelComposition` accepts optional `sessionStore`/`database` (plus `migrateSessions`) and `getSessionStore(kernel)` returns the published store; the kernel/composition does not own or close the `Database`.

SQLite persistence (Wave 02-C, ADR-018): `SqliteSessionStore` (`@nexus/infrastructure`, `packages/infrastructure/src/session-store.ts`) implements `SessionStore` plus `listCheckpoints`/`saveCheckpoint`/`resume` and `archive`/`restore` with the same semantics and `SessionError` categories as `InMemorySessionStore`; driver or SQL failures are wrapped as `SessionError` with `details.category: "persistence-failed"`, `details.operation` and `cause`. Migration `0002_sessions` (sessions, messages, checkpoints + indexes) is part of `infrastructureMigrations` after `0001_baseline` (`packages/infrastructure/src/migrations/0002-sessions.ts`); writes run inside `Database.transaction`; sessions are isolated by `session_id` in every query; JSON metadata/state is round-tripped (deep-cloned) on write and read; `resume()` reads run in one consistent snapshot via `Database.readTransaction` (`BEGIN DEFERRED` on `SqliteDatabase`; falls back to `transaction` when unavailable) — ADR-023. `SqliteDatabase` accepts optional `busyTimeoutMs` (`PRAGMA busy_timeout`, default 0) and `SqliteSessionStore` accepts optional `busyTimeoutMs`, `retries` (default 0) and `retryDelayMs` for busy/locked retry; retries apply only to SQLite busy errors and exhausted/default failures stay `SessionError` `persistence-failed`. Overlapping `resume()` snapshots on the same `SqliteDatabase` connection hit the nested-transaction guard (use one connection per concurrent reader). Optimistic `revision` checks remain a future follow-up (ADR-023). JSON cloning differs from `structuredClone`: `undefined` keys are dropped, `Date`/`Map`/`Set` are not preserved, and circular references are rejected (`invalid-session`/`invalid-message`/`invalid-checkpoint`) while `InMemorySessionStore` accepts them (documented divergence, ADR-018 §Decision 5; runtime behaviour unchanged in Wave 02-C).

## 7. Configuration contract

- Flat dotted keys (`core.name`, `feature.limit`) in `ConfigSnapshot.values`; snapshot carries `schemaVersion`, `loadedAt`, `sources`.
- Precedence: defaults < `ConfigStore` < environment.
- `ConfigSectionDefinition<T>`: `key`, `version`, `validate(raw): { ok: true; value } | { ok: false; issues }`. `ConfigService.section()` caches by key, throws `ConfigError` with `details.issues` on failure, and refuses a second validation under a different section version.
- Config store file: `{ "schemaVersion": "1.0.0", "values": { "<flat key>": <json value> } }` (`CONFIG_SCHEMA_VERSION`). Same-major migration chains are allowed via `ConfigMigration`; major mismatches require manual migration.
- Environment mapping (`parseEnvConfig`): `<PREFIX><SEGMENT>[__<SEGMENT>...]` lowercased, `__` -> `.`; default prefix `NEXUS_`. Values parse as booleans, `null`, numbers, JSON objects/arrays, otherwise stay strings. Example: `NEXUS_CORE='{"name":"nexus","logLevel":"debug"}'` sets key `core`; `NEXUS_FEATURE__ENABLED=true` sets `feature.enabled`.
- Core section `core` (`CORE_CONFIG_VERSION = "1.0.0"`): `{ name: string; logLevel: "trace" | "debug" | "info" | "warn" | "error" | "fatal" }`.

## 8. Workspace contract

`nexus.workspace.json`:

```json
{
  "schemaVersion": "1.0.0",
  "id": "uuid",
  "name": "My Workspace",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "metadata": {}
}
```

Records live under `files/`. Paths are relative to `files/`; absolute paths, NUL bytes and any path resolving outside `files/` are rejected with `WorkspaceError`. `Workspace` API: `readFile` (returns `null` when missing), `writeFile`, `removeFile` (returns boolean), `listFiles` (sorted POSIX paths), `updateManifest`, `readonly manifest/root/id/name/filesDirectory`. Supported manifest major: 1. Missing manifest -> `NotFoundError`; duplicate create -> `ConflictError`; corrupt/unsupported manifest -> `WorkspaceError`.

## 9. Contract tests

| Contract | Test file |
| --- | --- |
| Version helpers, compatibility | `packages/contracts/test/version.test.ts`, `contracts.test.ts` |
| Error model | `packages/contracts/test/errors.test.ts` |
| Event patterns | `packages/contracts/test/contracts.test.ts` |
| Module lifecycle / registry | `packages/core/test/lifecycle.test.ts`, `module-registry.test.ts`, `kernel.test.ts` |
| Events runtime | `packages/core/test/event-bus.test.ts`, event order in `kernel.test.ts` |
| Config | `packages/core/test/config.test.ts`, `packages/infrastructure/test/config-store.test.ts` |
| Workspace | `packages/core/test/workspace.test.ts` |
| Provider / capability | `packages/core/test/provider-registry.test.ts` |
| Domain contract versions / registry | `packages/contracts/test/domain-contracts.test.ts` |
| Provider domain version gate | `packages/core/test/provider-version-gate.test.ts`, `tests/wave-01.1-contracts.test.ts` |
| Provider contract additions | `packages/contracts/test/provider-contracts.test.ts` |
| Provider runtime skeleton | `packages/core/test/provider-runtime.test.ts` |
| Provider runtime service — catalog, lifecycle, dispatch, hooks (Wave 02-B) | `packages/core/test/provider-runtime-service.test.ts` |
| Runtime contract additions (Wave 02-A) | `packages/contracts/test/runtime-contracts.test.ts` |
| Agent runtime state machine / controller | `packages/core/test/agent-runtime.test.ts` |
| Agent registry, tool permissions, runtime service | `packages/core/test/agent-runtime-service.test.ts` |
| Session lifecycle / in-memory store / resume | `packages/core/test/session-runtime.test.ts` |
| Wave 02-B provider runtime (ProviderRuntime) | `packages/core/test/provider-runtime-service.test.ts`, `tests/wave-02b-provider-runtime.test.ts` |
| Wave 02-B agent runtime (AgentRegistry/AgentRuntime/provider port) | `packages/core/test/agent-runtime-service.test.ts`, `tests/wave-02b-agent-runtime.test.ts` |
| Wave 02-B additive API / dependency / event boundary checks | `tests/wave-02b-boundaries.test.ts` |
| Wave 02-C SQLite session store / migration 0002 | `packages/infrastructure/test/session-store.test.ts` |
| Wave 02-C kernel ProviderRuntime composition | `packages/core/test/composition.test.ts` |
| Wave 02-C runtime hardening (D-B3..D-B6) | `packages/core/test/runtime-hardening.test.ts` |
| Wave 02-C SQLite session persistence (independent) | `tests/wave-02c-session-persistence.test.ts` |
| Wave 02-C kernel composition (independent) | `tests/wave-02c-kernel-composition.test.ts` |
| Wave 02-C runtime hardening (independent) | `tests/wave-02c-runtime-hardening.test.ts` |
| Wave 02-C additive API / dependency / docs / CI boundary checks | `tests/wave-02c-boundaries.test.ts` |
| Wave 02-C docs consistency regression | `tests/wave-02c-docs-consistency.test.ts` |
| Wave 02-D session store kernel wiring | `packages/core/test/session-composition.test.ts` |
| Wave 02-D runtime domain events (provider/agent) | `packages/core/test/runtime-events.test.ts` |
| Wave 02-D AgentSessionBridge | `packages/core/test/agent-session-bridge.test.ts` |
| Wave 02-D SQLite concurrency hardening | `packages/infrastructure/test/session-concurrency.test.ts` |
| Wave 02-D session wiring (independent) | `tests/wave-02d-session-wiring.test.ts` |
| Wave 02-D runtime events / bridge (independent) | `tests/wave-02d-runtime-events.test.ts` |
| Wave 02-D concurrency hardening (independent) | `tests/wave-02d-concurrency.test.ts` |
| Wave 02-D additive API / dependency / CI boundary checks | `tests/wave-02d-boundaries.test.ts` |
| Wave 02-D docs consistency regression | `tests/wave-02d-docs-consistency.test.ts` |
| Wave 02-A independent contract verification | `tests/wave-02a-contracts.test.ts` |
| Wave 02-A additive API / dependency / event / CI boundary checks | `tests/wave-02a-boundaries.test.ts` |
| Database / migrations | `packages/infrastructure/test/database-migrations.test.ts` |
| Logging / diagnostics / metrics | `packages/infrastructure/test/logger.test.ts`, `diagnostics-metrics.test.ts` |
| CLI surface | `packages/cli/test/cli.test.ts` |
| Wave 02-E provider routing | `packages/core/test/provider-routing.test.ts` |
| Wave 02-E reference echo provider | `packages/cli/test/echo-provider.test.ts` |
| Wave 02-E CLI session commands | `packages/cli/test/session-commands.test.ts` |
| Wave 02-E agent run orchestration | `packages/core/test/agent-runner.test.ts` |
| Wave 02-E additive API / dependency / docs boundary checks | `tests/wave-02e-boundaries.test.ts` |
| Wave 02-E independent: provider routing | `tests/wave-02e-provider-routing.test.ts` |
| Wave 02-E independent: reference echo provider | `tests/wave-02e-echo-provider.test.ts` |
| Wave 02-E independent: CLI session commands | `tests/wave-02e-cli-sessions.test.ts` |
| Wave 02-E independent: agent run orchestration | `tests/wave-02e-agent-runner.test.ts` |
| Wave 02-E docs consistency regression | `tests/wave-02e-docs-consistency.test.ts` |
| Wave 03 product run command | `packages/cli/test/product-command.test.ts` |
| Wave 03 stream framing | `packages/core/test/stream-framing.test.ts` |
| Wave 03 observability bridge | `packages/core/test/observability-bridge.test.ts` |
| Wave 03 additive API / dependency / docs boundary checks | `tests/wave-03-boundaries.test.ts` |
| Wave 03 independent: product command | `tests/wave-03-product-command.test.ts` |
| Wave 03 independent: stream framing | `tests/wave-03-stream-framing.test.ts` |
| Wave 03 independent: observability bridge | `tests/wave-03-observability.test.ts` |
| Wave 03 docs consistency regression | `tests/wave-03-docs-consistency.test.ts` |
| Wave 04 SSE transport | `packages/core/test/sse.test.ts` |
| Wave 04 provider conformance kit | `packages/core/test/provider-conformance.test.ts` |
| Wave 04 recorded fixture provider | `packages/cli/test/fixture-provider.test.ts` |
| Wave 04 optimistic session revision | `packages/infrastructure/test/session-revision.test.ts` |
| Wave 04 additive API / dependency / docs boundary checks | `tests/wave-04-boundaries.test.ts` |
| Wave 05 tool registry | `packages/core/test/tool-registry.test.ts` |
| Wave 05 OmniRoute skill adapter | `packages/cli/test/omniroute-skill-adapter.test.ts` |
| Wave 05 OmniRoute discovery, permissions, failure and timeout | `tests/wave-05-omniroute.test.ts` |
| Wave 05 additive API / dependency / docs boundary checks | `tests/wave-05-boundaries.test.ts` |

## 10. Changing a contract

1. Decide the version bump (minor vs major) per section 2.
2. Update `packages/contracts/src` and `ContractRegistry` / `DefaultCompatibilityMatrix` (and the `DomainContractRegistry` seed for `provider`/`agent`/`session`) if the version changed; keep domain versions separate from global `CONTRACT_VERSION` ([contract-versioning.md](./contract-versioning.md)).
3. Update this document (tables above) and `docs/architecture/forward-compatibility.md` when the compatibility matrix changes.
4. Add or update contract tests; run `npm run verify`.
