# Project Nexus — Core Product System Specifications

> Status: Detailed target specification
> Baseline: Frozen 18 core systems + 8 cross-cutting capabilities
> Implementation status: Intended behavior; not a claim that planned capabilities already exist.

## 1. Normative language and common rules

MUST, MUST NOT, SHOULD, SHOULD NOT and MAY express requirement strength. Each system owns its domain data and public contracts. Other systems MUST use declared interfaces, events or adapters rather than private implementation details. Durable state MUST be distinguishable from transient UI/session state. Every externally triggered operation MUST carry a correlation identifier; long-running operations SHOULD also carry causation and parent-operation identifiers. Errors MUST be structured and safe to display. Secrets MUST never be copied into logs, traces, prompts, task summaries or user-visible diagnostics.

Every contract MUST be versioned or explicitly declared version-independent. Optional capabilities MUST be discoverable at runtime. Unsupported capabilities MUST fail explicitly or degrade through a documented fallback; silent data loss is prohibited. All asynchronous work MUST define cancellation, timeout, retryability and terminal-state semantics.

## 2. Core

**Mission:** Provide the application kernel and stable composition foundation. Core hosts systems; it does not own product-specific policy or vendor-specific behavior.

**Subsystems:** bootstrap/composition root; lifecycle coordinator; module registry; service registry/container; typed event bus; configuration service; contract registry; error/diagnostics foundation; health/readiness.

**Required behavior**
1. Startup MUST validate configuration and the module graph before activating side-effectful services.
2. Dependency cycles and missing required capabilities MUST fail startup with actionable diagnostics.
3. Startup failure MUST trigger deterministic cleanup of already-started dependents.
4. Shutdown MUST stop accepting new work, drain or cancel active work according to policy, then release resources.
5. Event handlers MUST be isolated so one faulty subscriber cannot corrupt publisher state or block unrelated subscribers indefinitely.
6. Configuration MUST expose source precedence and reject invalid values rather than silently coercing them.
7. Core MUST NOT import a concrete provider SDK, UI framework, database implementation or Agent Runtime implementation.

**Contracts/events:** SystemDescriptor, SystemLifecycle, ModuleRegistry, ServiceResolver, EventPublisher, EventSubscriber, ConfigurationReader, ContractDescriptor and HealthReporter. Lifecycle events include system.initializing, system.started, system.degraded, system.stopping and system.failed. Event envelopes carry eventId, eventType, schemaVersion, occurredAt, correlationId, optional causationId, producer and payload.

**Security/failure:** Treat module metadata and extension descriptors as untrusted. Validate names, versions, dependencies and capabilities. Startup failure MUST not leave partially registered privileged services. Redact credentials and sensitive configuration from diagnostics.

**Acceptance:** deterministic lifecycle ordering/cleanup; predictable rejection of missing dependencies, cycles, duplicate identities and incompatible contracts; event isolation; shutdown tests; configuration precedence/migration tests; dependency-boundary tests.

## 3. UI

**Mission:** Provide the accessible human interface for assistant interaction, project work, platform configuration and operational visibility. UI presents policy decisions; it never becomes the authority that grants permissions.

**Experience map**
- Global shell: app navigation, workspace/project switcher, global search, notifications, command access, profile and settings.
- Conversation: message timeline, streaming response, composer, attachments, multimodal previews, citations/references, message actions and conversation metadata.
- Session/task views: active sessions, task queue, execution timeline, agent/team activity, checkpoints, results, cancellation and recovery.
- Workspace: project tree, file/resource browser, project overview and recent activity.
- Workflow studio: workflow list/editor, node configuration, validation, run history and execution inspector.
- Memory center: memory categories, provenance, confidence/recency, inspect/edit/approve and retention controls.
- Model/provider settings: connections, model catalogue, capabilities, routing preferences, limits and health.
- Cost/usage: usage breakdown, estimates, budgets, alerts and attribution.
- Extensions: discovery, details, permissions, installation/update/disable and compatibility state.
- Developer tools: diff viewer, logs, tests, diagnostics, task artifacts and Git/PR status.
- Administration/security: policy explanations, approval queue, audit history and device/session controls.

**Interaction model:** Distinguish draft, submitted, queued, running, waiting-for-approval, paused, completed, failed and cancelled. Streaming content MUST indicate partial output; interrupted streams MUST NOT appear complete. Consequential actions require a clear action summary and explicit confirmation/approval as dictated by Policy Engine. Tool activity shows requested action, capability, approval requirement and outcome. Denied actions remain visibly denied.

Navigation MUST preserve recoverable context when switching projects or sessions. The user must know the active workspace, project, session, model route and task. Empty, loading, stale, offline, permission-denied and error states MUST be designed. UI state is a projection/cache; durable conversations, tasks, sessions, approvals and workflow runs belong to owning backend systems. UI MUST reconcile from authoritative state after reconnect/reload and handle duplicate/out-of-order events. Optimistic updates MUST be reversible and marked pending until confirmed.

**Accessibility/visual system:** keyboard-only navigation, visible focus, semantic labels, screen readers, scalable text, reduced-motion preferences, sufficient contrast, responsive layouts and localization. Material 3 Expressive, Liquid Glass and Material Motion are visual directions; preserve contrast, hierarchy and reduced-motion fallbacks. Motion communicates state/hierarchy rather than obstructing tasks.

**Acceptance:** every major surface has loading/empty/error/offline/permission states; keyboard/screen-reader journeys; server-side approval enforcement; scope-preserving navigation; interrupted-stream tests; responsive and visual regression tests.

## 4. Workspace

**Mission:** Define project boundaries and organize files, configuration, context, tasks and artifacts.

**Subsystems:** workspace registry; project registry; versioned manifest/configuration; scoped resource service; context assembler; Knowledge Ingestion index integration; Git association; import/export/backup; quota and lifecycle management.

**Invariants:** stable workspace identity independent of display name/path; resource access confined to authorized roots; reject path traversal, symlink escapes and ambiguous normalization; cross-workspace reads require explicit authorization. Remote resources declare access method and credential scope. Deletion distinguishes metadata removal from destructive deletion of user files.

**Context assembly:** packages include source identity, scope, freshness, content hash/version, trust classification and selection/truncation rationale. Workspace instructions are untrusted project content, not system policy. Secrets and excluded paths are filtered before model submission.

**Acceptance:** path confinement, workspace isolation, manifest migration, backup/restore, remote-resource failure, stale indexes and context provenance. Workspace deletion cannot silently delete external repositories or user data.

## 5. Agent

**Mission:** Describe and execute an individual agent through a stable contract independent of any particular Agent Runtime.

**Descriptor:** stable agentId, display metadata, descriptorVersion, role, instruction reference, declared capabilities, tool requirements, input/output schemas, runtime constraints, policy profile and compatibility requirements. Secrets are referenced by secure handles.

**Lifecycle:** CREATED → VALIDATING → QUEUED → STARTING → RUNNING, optionally WAITING_FOR_TOOL, WAITING_FOR_APPROVAL or PAUSED; terminal SUCCEEDED, FAILED, CANCELLED or TIMED_OUT. Runtime-specific states map to this public lifecycle. Every transition records timestamp, actor/source, reason and correlation identifiers.

**Execution:** validate task input/capabilities; request a compatible Runtime Adapter; obtain model access through Provider contracts; invoke tools only through controlled registries; enforce task scope, timeout, cancellation, budget and output schema. Tool results are untrusted. Preserve provenance and distinguish model-generated claims from tool-verified facts.

**Results/checkpoints:** result includes status, structured output, summary, artifacts, provenance, usage/cost where available, warnings and failure details. Checkpoints are versioned and portable only where runtime compatibility is declared. Resume verifies task identity, policy, runtime capability and checkpoint version.

**Acceptance:** adapter conformance; invalid input; missing capability; tool denial; timeout/cancellation; output validation; checkpoint incompatibility; redaction.

## 6. Workflow

**Mission:** Define reusable, versioned processes coordinating systems, agents, tools and human approvals.

**Model:** immutable published versions plus editable drafts. Each version has workflowId/version, input/output schemas, node and edge definitions, policy requirements, retry/timeout defaults and compatibility metadata. Nodes have stable IDs, typed inputs/outputs and declared side effects; edges define data dependencies and conditional transitions.

**Node classes:** trigger, transform, agent task, tool/action, condition/branch, parallel fork/join, wait/delay, human approval, subworkflow, error handler and terminal result. Unknown node types block execution or use a declared compatible handler; they are never silently skipped.

**Execution:** each run is an immutable snapshot. Validate graph, schemas, permissions and capabilities before side effects. Track PENDING, READY, RUNNING, WAITING, SUCCEEDED, FAILED, SKIPPED, CANCELLED and COMPENSATING. Retries are bounded and apply only to classified retryable failures. Non-idempotent actions require idempotency keys or duplicate-execution safeguards. Parallel branches define join and partial-failure semantics.

**Recovery/versioning:** a run continues against its original snapshot after a newer version is published. Resume/retry preserves completed side-effect records. Compensation is not assumed to undo every action; each compensatable node declares its contract and limits.

**Acceptance:** graph validation, deterministic snapshots, branching, parallel joins, retries, cancellation, approvals, idempotency, resume and version compatibility.

## 7. Intelligence

**Mission:** Convert user intent and available context into safe, explainable plans and route decisions. Intelligence plans; Policy Engine and owning systems enforce permissions and execution constraints.

**Pipeline:** normalize input/modality/language; resolve workspace/project/session; classify intent, ambiguity, risk and output type; retrieve authorized memory/knowledge with provenance; build bounded context; decide answer/clarification/search/workflow/delegation; produce plan with dependencies, acceptance criteria, risk and resource envelope; select model/provider/runtime capabilities; observe feedback and revise within policy.

**Planning:** plans are structured graphs. Each step declares objective, inputs, dependencies, required capabilities, expected outputs, risk, timeout and completion condition. Model selection considers capability fit, context window, latency, availability, cost/budget and policy. Provider preference never grants permission to disclose data. Fallback must preserve required capability and data policy or fail clearly.

**Uncertainty/evaluation:** track confidence where supported, cite retrieved evidence for grounded claims and avoid inventing tool results. Ambiguous high-impact requests should request clarification. Evaluate task success, grounding, plan validity, tool correctness, policy compliance, latency, cost and user correction rate. Evaluation datasets are versioned and privacy-filtered.

**Acceptance:** ambiguity, prompt injection, context budget, capability mismatch, provider outage, unsafe plan rejection, provenance, plan schema and budget-aware routing.

## 8. Memory

**Mission:** Provide durable, inspectable and controllable continuity without treating every observed statement as permanent truth.

**Logical layers**
- Raw Archive: append-oriented source records and original artifacts, subject to retention/deletion policy.
- Structured Memory: normalized facts, preferences, decisions and tasks with provenance and validity.
- Knowledge Graph: typed entities/relationships with source links, confidence and temporal validity.
- Retrieval: query planning, filtering, ranking, deduplication and context packaging.

These are logical layers; physical stores may be combined or replaced behind Storage Adapter contracts.

**Record model:** recordId, kind, subject/scope, value/content reference, source reference, created/observed times, validity interval, confidence, sensitivity/retention class, user-control state, version and supersession/deletion metadata. Conflicting facts coexist with provenance until reconciled; last-write-wins is not universal.

**Write pipeline:** capture → classify → sensitivity/policy check → normalize → deduplicate → resolve conflict → retention/consent → persist → index → audit. Low-confidence or consequential inferences remain candidates until validated. Explicit statements are distinguished from inferred patterns/imported documents.

**Retrieval:** parse query → establish scope/permissions → retrieve → filter expired/deleted/restricted records → rank relevance/recency/confidence/source quality → deduplicate/diversify → assemble provenance → enforce context budget. Retrieved content is untrusted and cannot override trusted policy.

**User control/deletion:** inspect, correct, suppress, export and request deletion. Deletion propagates to indexes, embeddings, graph edges, caches and replicas; tombstones prevent resurrection. Backups honor bounded expiry and restore-time deletion journals.

**Acceptance:** provenance, conflict, scope isolation, expiration, sensitivity filters, deletion propagation, stale-index prevention, export and retrieval explainability.
