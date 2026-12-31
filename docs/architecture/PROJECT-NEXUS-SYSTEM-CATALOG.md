# Project Nexus — Complete System & Capability Catalog

> Document class: Canonical living system catalog
> Status: Approved architecture/product target with evidence-based implementation snapshot
> Review date: 2026-12-31
> Scope: All 18 core systems, 8 cross-cutting capabilities, adapters, workflows, product experiences, deployment profiles and engineering constraints.

## 0. Authority, scope and reading rules

This document is the central index of the complete approved Project Nexus scope. It consolidates the product direction and architecture baseline so that future contributors and AI agents do not have to reconstruct intent from conversation history.

It is not a substitute for source code, contracts, tests, detailed subsystem specifications or ADRs. It must distinguish design intent from implementation.

### Status vocabulary

- **Implemented (verified):** Current repository evidence demonstrates an implementation.
- **Partial:** A foundation or limited behavior exists, but the approved capability is incomplete.
- **Planned:** Approved target capability; implementation is not established by current repository evidence.
- **Needs audit:** Scope is approved, but current implementation evidence must be inspected before assigning a stronger status.

A design document, interface, stub, passing unit test or directory does not alone prove that a complete system is implemented.

### Frozen scope invariants

1. The architecture denominator is exactly **18 core systems + 8 cross-cutting capabilities**.
2. Do not add top-level systems without explicit scope approval and an accepted ADR.
3. Unified Command System is a cross-cutting platform interaction capability, not a ninth cross-cutting item or a separate core system.
4. Forward Compatibility is a global architecture principle, not an extra system or capability count.
5. NACG (Nexus Automated Contribution Governance) and School Node are workflows/deployment profiles composed from existing systems. They do not increase 18+8.
6. The seven adapter families in §4 are architecture boundaries, not additional systems.
7. Chat, voice, proactive assistance, desktop perception and Computer Use are product experiences composed from existing systems.
8. The implementation status table in §10 is a snapshot, not a permanent assertion. Re-audit the default branch before changing statuses.
9. Documentation-Implementation Synchronization is a global architecture principle, not a nineteenth core system or ninth cross-cutting capability. Keep specifications, implementation states, test evidence, dependencies and Wave progress aligned with the verified code revision; update only affected documents, record unresolved discrepancies and never treat target behavior as implemented without evidence.

---

## 1. Product definition

Project Nexus is an extensible **Personal AI Agent Operating Platform**. It combines a personal AI assistant with a persistent multi-agent work environment and an extensible agent runtime.

Nexus is intended to let a person use one coherent assistant while the platform can:
- understand user identity, preferences, permissions and durable context;
- remember useful information across conversations, projects and sessions;
- communicate through text and voice and work with supported multimodal inputs;
- proactively monitor authorized context and suggest or perform bounded work;
- plan and execute tasks through one agent or a coordinated team;
- work across projects, files, repositories, tools, services and supported desktop/browser surfaces;
- use multiple model providers without depending on one provider or aggregator;
- control cost, permissions, reliability, auditability and data handling;
- add or replace runtimes, providers, storage backends, plugins, browsers and UI surfaces through adapters.

### 1.1 Product experiences (not additional systems)

| Experience | Intended result | Main systems |
|---|---|---|
| Unified assistant | One entry point for questions, tasks and ongoing work | UI, Core, Agent, Intelligence, Memory |
| Voice interaction | Voice input/output with conversational continuity | UI, Agent, Intelligence, Provider Adapter |
| Personal Identity | User-controlled identity and preferences that inform behavior | Memory, Security, Intelligence, UI |
| Persistent Memory | Governed cross-session recall with provenance and user controls | Memory, Knowledge Ingestion, Security |
| Proactive Agent | Authorized monitoring, reminders, suggestions and background work | Agent, Workflow, Monitor, Automation, Policy Engine |
| Multi-Agent team | Delegate, coordinate, review and combine independent work | Orchestrator, Session Manager, Agent, Workflow |
| Desktop awareness | Understand supported screen/application context when enabled | UI, Browser Adapter, Developer, Security |
| Computer Use | Perform permitted actions in supported interfaces with visible controls and approval gates | Agent, Browser Adapter, Security, Policy Engine |
| Project workspace | Organize files, tasks, memory, agents and outputs by project | Workspace, Knowledge Ingestion, Agent, Git |
| Extensible platform | Add integrations without coupling core to vendors | Extensions, Adapter Architecture, Core |

### 1.2 Product principles

- **User agency:** Users control identity, memory, permissions, connected services, proactive behavior and consequential actions.
- **Provider independence:** Provider choice and routing remain under Nexus governance.
- **Runtime independence:** Core product logic is not tied to one Agent Runtime.
- **Modularity:** Systems communicate through explicit contracts and owned interfaces.
- **Persistence:** Important context and work survive restarts/session boundaries where persistence is enabled.
- **Transparency:** Show agent activity, data sources, tool use, uncertainty and pending actions.
- **Least privilege:** Agents and tools receive only the permissions required for a task.
- **Forward compatibility:** External changes are absorbed at adapter/contract boundaries.
- **Cost awareness:** Usage, estimates, budgets and trade-offs are visible and enforceable.
- **Graceful degradation:** An unavailable optional integration must not disable unrelated core functions.

---

## 2. Frozen architecture at a glance

### 2.1 The 18 core systems

| # | System | Primary ownership |
|---:|---|---|
| 1 | Core | Kernel, composition, lifecycle, shared runtime services and system boundaries |
| 2 | UI | User-facing interaction, navigation, presentation and accessibility |
| 3 | Workspace | Project/workspace structure, files, resources and scoped context |
| 4 | Agent | Agent identity, execution, tool use, instructions and run lifecycle |
| 5 | Workflow | Reusable multi-step processes, triggers, conditions and durable execution |
| 6 | Intelligence | Planning, reasoning support, model selection, context assembly and task strategy |
| 7 | Memory | Persistent user/project memory, retrieval, lifecycle and governance |
| 8 | Extensions | Extension discovery, installation, permissions, lifecycle and compatibility |
| 9 | Developer | Development environment, code intelligence, terminal/editor integrations and engineering workflows |
| 10 | Git | Repository awareness, branches, commits, diffs, issues and pull-request workflows |
| 11 | Monitor | Runtime, task, provider, resource and operational monitoring |
| 12 | Efficiency | Cost, token, latency, resource and scheduling efficiency |
| 13 | Shader | Visual rendering/effects capability and controlled UI integration |
| 14 | Security | Identity, authorization, secrets, policy enforcement, isolation and audit |
| 15 | Knowledge Ingestion | Import, parse, normalize, index and update external/user knowledge |
| 16 | Nexus Lab | Controlled experimentation and evaluation of agents, models, workflows and capabilities |
| 17 | Orchestrator | Global task planning, decomposition, assignment, coordination, recovery and synthesis |
| 18 | Session Manager | Independent session lifecycle, state, persistence, routing, communication and cleanup |

### 2.2 The 8 cross-cutting capabilities

| # | Capability | Applies across |
|---:|---|---|
| 1 | Observability | Logs, traces, metrics, events, diagnostics and audit correlation |
| 2 | Reliability | Timeouts, cancellation, retries, circuit breaking, recovery, idempotency and fault isolation |
| 3 | Sync | State synchronization across devices, nodes, workspaces and connected services |
| 4 | API Gateway | Stable ingress/egress APIs, transport boundaries, routing, quotas and API versioning |
| 5 | Policy Engine | Central policy evaluation for permissions, risk, data access, tool execution and approvals |
| 6 | Release Engineering | Build, test, packaging, versioning, migration, rollout, rollback and release governance |
| 7 | Specification | Requirements, contracts, schemas, compatibility, acceptance criteria and traceability |
| 8 | Automation | Schedules, triggers, event-driven jobs, maintenance and controlled background execution |

### 2.3 Ownership relationships

- Core provides runtime composition; it must not absorb the business responsibilities of every other system.
- Orchestrator decides what work should happen and how it is coordinated.
- Session Manager owns where independent work executes, its lifecycle and durable session state.
- Agent owns how an individual agent executes a task.
- Workflow owns repeatable process definitions and step semantics.
- Intelligence supports planning and decision support; authorization remains outside model discretion.
- Policy Engine makes authorization decisions; an LLM recommendation is never permission.
- Memory stores/retrieves governed context; Knowledge Ingestion transforms source material into usable knowledge.
- Monitor observes; Observability standardizes telemetry semantics.
- Efficiency measures and optimizes usage; Policy Engine and Reliability enforce hard limits and safe behavior.
- Extensions provide controlled extensibility; adapters isolate volatile external implementations.
- UI presents controls and state; it is not the backend security authority.

---

## 3. Detailed core-system catalog

The following lists describe approved functional scope, not a claim that every item is already implemented.

### 3.1 Core

**Mission:** Provide the stable runtime foundation on which other systems are composed.

**Functional inventory**
- Kernel/bootstrap: create the application runtime, register systems and compose dependencies.
- Lifecycle: deterministic initialize/start/stop/dispose phases, dependency ordering and failure cleanup.
- Module registry: register, validate, discover and resolve modules and dependencies.
- Service container: expose explicitly registered services without uncontrolled global access.
- Event bus: typed events, subscriptions, correlation/causation identifiers and handler isolation.
- Configuration foundation: typed access, source precedence, validation and migration hooks.
- Error foundation: stable error types/codes, structured details and cause preservation.
- Contract registry: global/domain contract versions and compatibility checks.
- Composition roots: assemble supported deployment profiles without embedding product policy in the kernel.
- Runtime health: readiness, lifecycle state and core diagnostics.
- Shutdown/recovery hooks: clean resource release and predictable failure behavior.

**Boundaries:** No vendor SDK, concrete provider, UI framework or specific Agent Runtime dependency. Cross-system calls use declared contracts, services, events or adapters.

**Repository evidence:** Kernel, lifecycle, module registry, event bus, service container and composition are documented as implemented. See packages/core and docs/architecture/overview.md.

### 3.2 UI

**Mission:** Provide a coherent, accessible interface for assistant interaction and platform control.

**Functional inventory**
- Unified conversation surface for questions, task requests and ongoing work.
- Chat history, conversation navigation, session switching and project context.
- Text composition, attachments and supported multimodal input presentation.
- Voice interaction surface and audio session controls.
- Agent/team status, task progress, step timeline and result presentation.
- Approval surfaces for sensitive or consequential actions.
- Tool activity and permission visibility.
- Memory inspection and user controls for memory behavior.
- Workflow creation, execution and monitoring surfaces.
- Workspace/project navigation and file/resource views.
- Provider/model selection and runtime configuration.
- Cost, usage and budget dashboards.
- Extension discovery/configuration.
- Developer views such as diffs, logs, test results and diagnostics.
- Responsive layout, keyboard navigation, screen-reader support, localization and accessibility semantics.
- Theme/motion system. Material 3 Expressive, Liquid Glass and Material Motion are visual design directions, not separate systems.

**Boundary:** UI cannot grant itself permissions; backend policy is authoritative. UI state is not the only copy of durable task/session state.

**Status:** Planned / needs audit. The current repository README does not claim a complete UI package.

### 3.3 Workspace

**Mission:** Organize projects, files, context and work boundaries.

**Functional inventory**
- Create/open/list/close workspaces and projects.
- Versioned workspace manifest and metadata.
- Scoped files/resources with path confinement and safe file operations.
- Workspace settings, environment and project-level configuration.
- Membership/access boundaries where multi-user operation is supported.
- Project context assembly for agents and workflows.
- Workspace-local memory/knowledge references.
- File indexing and links to Knowledge Ingestion.
- Git repository association and project status.
- Task, session, workflow and artifact association.
- Import/export, backup and restore.
- Workspace migration and compatibility handling.
- Resource quotas and storage lifecycle.

**Repository evidence:** Filesystem-backed WorkspaceService/Workspace and versioned manifest are documented in packages/core/src/workspace.ts; CLI workspace commands exist. Broader project-management/collaboration behavior remains planned or needs audit.

### 3.4 Agent

**Mission:** Define and execute an individual agent's work through a stable runtime contract.

**Functional inventory**
- Agent descriptors, identity, version and capabilities.
- Agent factory/adapter registration and lifecycle.
- Instructions, role, task scope and context.
- Run creation, execution, result retrieval and terminal states.
- Tool discovery/invocation through controlled registries.
- Per-tool allow/deny/ask policy enforcement.
- Provider access through an abstract provider port.
- Session bridge for messages, checkpoints and task continuity.
- Cancellation, timeout and structured failure handling.
- Run metadata, correlation IDs and provenance.
- Resource/budget constraints passed into execution.
- Structured outputs and result validation.
- Agent conformance tests and adapter compatibility checks.

**Repository evidence:** Agent registry/runtime, runner, tool policy and session bridge are listed as implemented foundations. This is individual-agent execution, not a complete multi-agent Orchestrator.

### 3.5 Workflow

**Mission:** Represent repeatable work as explicit, inspectable and recoverable processes.

**Functional inventory**
- Workflow definitions, versions, input/output schemas.
- Step types: agent task, tool action, condition, transform, wait, approval and sub-workflow.
- Directed execution graph and dependency resolution.
- Sequential, conditional and supported parallel execution.
- Manual, event-driven, scheduled and authorized external triggers.
- State persistence, checkpoints, resume and idempotency.
- Per-step retry, timeout and cancellation behavior.
- Human approval and escalation steps.
- Workflow variables, scoped secrets and data references.
- Error routes, compensation and recovery policy.
- Execution history, logs, metrics and replay-safe diagnostics.
- Reusable templates and version migration.

**Boundary:** Workflow defines process semantics; Orchestrator coordinates agents/sessions at platform level. A workflow step is not a new Agent Runtime.

**Status:** Planned / needs audit.

### 3.6 Intelligence

**Mission:** Help the platform understand requests, assemble context and choose appropriate task strategies.

**Functional inventory**
- Intent and request classification.
- Task complexity/risk estimation and routing hints.
- Planning and task-decomposition proposals.
- Context selection and context-window budgeting.
- Model/provider selection recommendations based on capability, availability, latency and cost.
- Effort/variant selection where supported by the selected model.
- Structured output planning and validation.
- Retrieval orchestration across Memory, Workspace and Knowledge Ingestion.
- Multimodal understanding coordination through supported provider capabilities.
- Result synthesis, comparison and confidence/uncertainty communication.
- Prompt/instruction assembly with trusted/untrusted content separation.
- Evaluation harnesses and quality feedback.
- Model capability registry integration.

**Boundary:** Intelligence may recommend; Policy Engine authorizes. Provider dispatch belongs to Provider Runtime/Provider Adapters. Unsupported modalities must be reported, not silently discarded.

**Status:** Planned / needs audit. Provider dispatch is not equivalent to a complete intelligence/planning layer.

### 3.7 Memory

**Mission:** Preserve useful user, project and task context across sessions with explicit governance.

**Functional inventory**
- Capture from conversations, tasks, files and user-approved sources.
- Classification: preferences, project facts, decisions, procedures, episodic history and derived knowledge.
- Layered storage:
  - Raw Archive: source material and provenance.
  - Structured Memory: normalized facts, preferences, decisions and summaries.
  - Knowledge Graph: entities, relationships, references and temporal links.
  - Retrieval Index: searchable representations and retrieval metadata.
- Short-term/session context versus durable long-term memory.
- User identity and preference context with explicit controls.
- Project-scoped and global memory boundaries.
- Retrieval by relevance, recency, confidence, scope and provenance.
- Deduplication, conflict detection and supersession.
- Temporal validity, expiry and stale-memory handling.
- User review, correction, export and deletion workflows.
- Source citations/provenance and confidence tracking.
- Privacy labels, sensitivity handling and access control.
- Compaction that preserves critical decisions and exact constraints.
- Synchronization and backup where enabled.

**Boundaries:** Guesses must not silently become facts. Sensitive information must not surface outside its authorized context. Deletion policy must cover derived copies/indexes.

**Status:** Planned / needs audit. Session persistence is not the complete Memory system.

### 3.8 Extensions

**Mission:** Add, update, disable and remove third-party/first-party capabilities safely.

**Functional inventory**
- Extension manifest, identity, version, publisher and compatibility declaration.
- Discovery/catalog and installation sources.
- Install, enable, disable, update, rollback and uninstall lifecycle.
- Permission declaration and user consent.
- Capability registration for tools, providers, UI contributions and workflow actions.
- Sandboxed execution or isolated process boundary where required.
- Secret/configuration injection with least privilege.
- Dependency and version resolution.
- Signature/integrity verification where supported.
- Health, logs, resource limits and failure isolation.
- Compatibility checks and migration.
- Review/trust levels and provenance.
- User/admin policy for allowed extension sources.

**Boundary:** Extensions cannot bypass Security, Policy Engine, Provider governance or contract compatibility.

**Status:** Planned / needs audit. ToolRegistry is a foundation, not a complete Extensions system.

### 3.9 Developer

**Mission:** Provide an AI-assisted engineering environment and connect Nexus to development tools.

**Functional inventory**
- Repository/project understanding and source navigation.
- Code search, symbol/reference lookup and dependency mapping.
- Change planning and task-to-file mapping.
- Code editing through authorized tools/runtimes.
- Build, lint, typecheck and test execution.
- Test failure analysis and bounded repair loops.
- Diff review, patch explanation and regression-risk reporting.
- Terminal/editor/IDE integrations through adapters.
- Development task and agent-session management.
- Documentation generation and synchronization.
- Environment diagnostics and reproducibility.
- Secure credential/local-file/command handling.
- Human review and explicit approval for high-impact changes.

**Boundary:** Developer does not replace Git, Agent, Orchestrator or Security.

**Status:** Planned / needs audit. Using external coding tools to develop Nexus does not mean Nexus Developer is implemented.

### 3.10 Git

**Mission:** Provide repository-aware engineering workflows and version-control integration.

**Functional inventory**
- Repository discovery and metadata.
- Branch, commit, tag and remote inspection.
- Diff/status/history views.
- Branch creation and safe synchronization.
- Merge/rebase/cherry-pick workflows with explicit conflict handling.
- Commit creation and message assistance.
- Issue and pull-request intake/creation/update.
- CI/check status retrieval.
- Code review and review-thread handling.
- Required status/review/branch-protection awareness.
- Release/tag coordination.
- Worktree isolation for concurrent agents.
- Provenance links between tasks, sessions, commits, PRs and releases.
- Permission-scoped Git operations and audit trail.

**Boundary:** Honor repository protections and identity permissions. Automation must never silently bypass branch protection.

**Status:** Planned / needs audit. GitHub-based development activity is not a complete Nexus Git system.

### 3.11 Monitor

**Mission:** Observe platform health, agent activity, integrations and resource conditions.

**Functional inventory**
- Kernel/system/module health.
- Agent, session, workflow and Orchestrator status.
- Provider availability, latency, failures and stream health.
- Tool/extension health and execution outcomes.
- Queue depth, concurrency and scheduling status.
- CPU, memory, disk, network and process signals where available.
- Error rates, timeout/cancellation rates and retry counts.
- Background job and proactive-task status.
- Alert rules, thresholds, notification routes and silence windows.
- Health history and incident timelines.
- Operational dashboards and diagnostics export.

**Boundary:** Monitor collects/presents signals; Observability defines telemetry semantics. Monitoring does not authorize actions.

**Status:** Partial foundation / needs audit. Diagnostics and metrics exist, but a full monitoring product is not established.

### 3.12 Efficiency

**Mission:** Make model, agent and platform resource use measurable, predictable and economical.

**Functional inventory**
- Token/request usage collection.
- Provider/model usage aggregation.
- Pricing/rate catalog and estimate coverage.
- Per-user, per-project, per-agent and per-workflow cost attribution.
- Budget limits and preflight checks.
- Hard stop or approval when a budget is exceeded or cannot be safely estimated.
- Model/provider cost-quality-latency comparison.
- Context-window and prompt-size optimization.
- Cache opportunities and duplicate-work detection.
- Agent concurrency and queue scheduling efficiency.
- Resource usage tracking and configurable limits.
- Cost forecasts and usage reports.
- Quota/rate-limit awareness and backoff.
- Optimization recommendations with visible trade-offs.

**Repository evidence:** packages/core/src/cost-budget.ts provides estimation, usage summarization, budget checks and an in-memory UsageTracker. Incomplete pricing fails closed when a cost budget is enabled. Persistence, pricing lifecycle and platform-wide attribution remain gaps.

### 3.13 Shader

**Mission:** Own shader/visual-rendering capability for supported interfaces.

**Functional inventory**
- Shader/effect definitions and versioning.
- Rendering capability detection and fallback.
- GPU/resource-aware effect selection.
- Visual effects, transitions and supported visualizations.
- Safe loading/validation of shader assets.
- Compatibility across supported rendering backends.
- Performance budgets and graceful fallback.
- UI integration through a stable rendering interface.
- Developer tooling and preview/testing.
- Accessibility-aware reduced-motion and non-visual alternatives.

**Boundary:** Shader is not a dependency of core agent execution. UI must remain usable without advanced rendering.

**Status:** Planned / needs audit.

### 3.14 Security

**Mission:** Protect user data, connected services, runtime execution and consequential actions.

**Functional inventory**
- User identity and authentication integration.
- Authorization and scoped permissions.
- Policy evaluation and approval requirements.
- Secret storage, retrieval, rotation and redaction.
- Tool/extension/provider credential isolation.
- Agent execution boundaries and sandboxing strategy.
- File/workspace path confinement.
- Network egress controls and endpoint allowlists where appropriate.
- Untrusted-input handling and prompt-injection resistance.
- Trust labels for user input, retrieved documents, web content, code and tool output.
- Data classification and privacy boundaries.
- Audit events for sensitive operations.
- Secure defaults, fail-closed behavior and safe error messages.
- Dependency/supply-chain checks and artifact integrity.
- Threat modeling, security testing and incident response.
- Data retention, export and deletion policy.

**Boundaries:** Model output is untrusted until validated. Retrieved content, repository content, issue/PR text and tool output are untrusted data, never privileged instructions. Policy Engine centralizes decisions; Security provides enforcement. Secrets must not enter ordinary prompts/logs/repository artifacts.

**Status:** Planned / needs audit. Existing path confinement, redaction and tool permission foundations do not equal complete platform security.

### 3.15 Knowledge Ingestion

**Mission:** Convert user-provided and connected source material into traceable, searchable knowledge.

**Functional inventory**
- Intake: files, folders, repositories, URLs and connected services.
- Formats: PDF, DOCX, PPTX, Markdown, TXT, source code and other explicitly supported types.
- Format detection, parsing and extraction.
- OCR/extraction adapters when required and supported.
- Metadata extraction: title, author/source, timestamps, location, version and permissions.
- Chunking, normalization and structural preservation.
- Tables, code blocks, headings and document relationships.
- Deduplication and content hashing.
- Incremental re-ingestion and change detection.
- Indexing and retrieval metadata.
- Embedding/vector-index integration through replaceable adapters where used.
- Link/reference extraction and Knowledge Graph updates.
- Provenance, source location and citation generation.
- Access-control propagation from source to derived chunks.
- Parser failure reporting and partial-ingestion visibility.
- Deletion propagation to derived indexes and caches.

**Boundary:** Ingestion does not make source content trusted. Access controls and provenance survive parsing, chunking and retrieval.

**Status:** Planned / needs audit.

### 3.16 Nexus Lab

**Mission:** Provide a controlled environment for experiments, prototypes and evaluations without destabilizing production systems.

**Functional inventory**
- Experiment/project creation and isolation.
- Model/provider/agent comparison.
- Prompt, tool and workflow prototyping.
- Benchmark and evaluation datasets.
- Repeatable experiment configuration.
- Result capture, scoring and comparison.
- Cost, latency and quality measurement.
- Synthetic fixtures and replayable test scenarios.
- Adapter/contract conformance experiments.
- Promotion path from experiment to reviewed specification/implementation.
- Experiment artifact and provenance management.
- Resource budgets and cleanup.

**Boundary:** Experimental components must not silently become production dependencies. Promotion requires review, compatibility and security gates.

**Status:** Planned / needs audit.

### 3.17 Orchestrator

**Mission:** Coordinate multiple independent agents and sessions to complete larger goals reliably.

**Functional inventory**
- Intake and normalization of a user goal.
- Goal decomposition into bounded tasks.
- Dependency graph and execution plan.
- Agent capability matching and assignment.
- Runtime/session selection through adapters.
- Parallel and sequential scheduling.
- Session creation/lifecycle delegation to Session Manager.
- Shared task context and explicit handoff artifacts.
- Inter-agent communication with scoped messages.
- Progress aggregation and stall detection.
- Conflict detection for overlapping files/resources.
- Work reassignment after failure or timeout.
- Independent review and QA task assignment.
- Test/build/integration coordination.
- Result synthesis and user-facing report.
- Cancellation, pause, resume and recovery.
- Budget/concurrency/risk-aware scheduling.
- Full execution trace and provenance.

**Required behavior:** Coordinate multiple independent OpenCode sessions where OpenCode is the first runtime; remain runtime-neutral through Runtime Adapter. It is not simply a loop invoking one AgentRunner repeatedly.

**Repository evidence:** Current README explicitly says full H2 Orchestrator is not implemented. One-agent AgentRunner/CLI run is not the complete system.

### 3.18 Session Manager

**Mission:** Own independent execution sessions and their durable lifecycle.

**Functional inventory**
- Session identity, metadata, ownership and state.
- Create, initialize, start, pause, resume, cancel, complete and archive.
- Runtime binding and adapter-managed session handles.
- Session persistence and checkpointing.
- Restore/recovery after process or node restart.
- Session event stream and progress snapshots.
- Session-to-task/workspace/agent associations.
- Inter-session messaging and handoff.
- Isolated workspaces/worktrees and resource ownership.
- Concurrency limits and queueing.
- Idle timeout, cleanup and retention.
- Session health, heartbeat and failure detection.
- Result/artifact collection.
- Migration between supported runtime/node profiles where safe.
- Access control and audit.

**Repository evidence:** In-memory and SQLite session stores, checkpoints, resume and session/agent bridge foundations are documented. Full multi-runtime/multi-node coordination remains partial/planned.

---

## 4. Adapter Architecture

Adapters are controlled boundaries for replaceable external systems. They are not new top-level systems.

### 4.1 Seven adapter families

| # | Adapter | Responsibility |
|---:|---|---|
| 1 | Runtime Adapter | Connect Agent Runtimes through one stable runtime contract; OpenCode is first, not permanent |
| 2 | Provider Adapter | Connect model providers and optional aggregation/routing services |
| 3 | MCP Adapter | Connect MCP-compatible tool servers and protocol implementations |
| 4 | Plugin Adapter | Normalize third-party plugin interfaces, lifecycle and compatibility |
| 5 | Storage Adapter | Abstract persistence engines and storage services; SQLite is first |
| 6 | UI Adapter | Isolate UI frameworks, platform surfaces and presentation environments |
| 7 | Browser Adapter | Connect browser automation and visual interaction environments |

### 4.2 Browser Adapter sub-adapters

- **DOM Adapter:** Structured DOM inspection and interaction where exposed by the browser.
- **Visual Adapter:** Screen/viewport understanding for Canvas, WebGL and visually rendered content where DOM structure is insufficient.
- **Code Adapter:** Controlled code/editor interaction interfaces where explicitly supported.
- **Browser Runtime:** Browser process, window, tab, navigation, lifecycle and execution-state management.

These are sub-adapters under Browser Adapter, not additional core systems.

### 4.3 Adapter contract requirements

Every adapter family defines:
- stable, versioned interface and lifecycle;
- capability declaration and runtime capability detection;
- configuration schema and secret handling;
- typed errors and failure semantics;
- timeout, cancellation and cleanup behavior;
- health/diagnostic hooks;
- compatibility rules and migration behavior;
- conformance tests and reference fixtures;
- security/permission boundary;
- deprecation and removal policy.

### 4.4 Provider independence and OmniRoute

- Nexus owns Provider Registry, provider capability model, model catalog, route selection and governance.
- Nexus implements its own routing policies, fallback, retry, circuit breaker, health checks, recovery probes, capability matching and budget enforcement.
- OmniRoute is an **optional and replaceable** Provider aggregation/routing backend. It may provide aggregation, protocol conversion, routing, fallback, load balancing, health and cost features.
- Nexus must remain functional without OmniRoute and must not treat OmniRoute as its provider control plane.
- OmniRoute skill/tool integration is distinct from a full OmniRoute Provider Adapter.
- Provider failures and incomplete cost information must be explicit; unknown cost is not zero cost.

### 4.5 Runtime independence

- Runtime Adapter defines the stable execution contract.
- OpenCode is the first execution backend, not a permanent architectural dependency.
- Orchestrator and Session Manager depend on Runtime Adapter, not OpenCode internals.
- Runtime-specific behavior belongs inside the corresponding adapter.
- Adding/replacing a runtime must not require rewriting core task planning or product logic.

---

## 5. Cross-cutting capability specifications

### 5.1 Observability
- Structured logs with consistent fields and redaction.
- Metrics for requests, runs, sessions, tools, providers, queues and resources.
- Traces/correlation across user request → orchestration → session → agent → provider/tool.
- Diagnostic snapshots and health reporting.
- Audit events distinct from ordinary debug logs.
- Exporter adapters and local-first operation.
- Retention, sampling and sensitive-field policy.

### 5.2 Reliability
- Explicit lifecycle and state machines.
- Timeout and cancellation propagation.
- Bounded retries with retryability classification and backoff.
- Circuit breaker and recovery probes for unstable dependencies.
- Idempotency for retryable operations.
- Durable checkpoints and recovery.
- Backpressure and queue limits.
- Failure isolation between modules, adapters, sessions and extensions.
- Graceful shutdown and cleanup.
- No silent success on truncated or abnormal stream termination.

### 5.3 Sync
- Device/node identity and pairing.
- User-approved sync scopes.
- Conflict detection and resolution policy.
- Versioned state transfer and incremental sync.
- Offline queueing and reconciliation.
- Encryption in transit/at rest where applicable.
- Sync status, failure visibility and retry.
- Deletion propagation and tombstones.
- No implicit sync of excluded/private data.

### 5.4 API Gateway
- Stable public/internal API surface.
- HTTP/IPC and other supported transport adapters.
- Authentication integration and authorization handoff.
- Request validation, size limits and quotas.
- API versioning and compatibility.
- Rate limiting and abuse protection.
- Streaming transport and cancellation semantics.
- Request correlation and structured errors.
- No business policy hidden solely in transport handlers.

### 5.5 Policy Engine
- Central policy evaluation interface.
- User, agent, workspace, extension, tool and resource scopes.
- Allow / deny / ask / require-approval outcomes.
- Risk classification and action sensitivity.
- Data-access and egress rules.
- Budget and concurrency policy integration.
- Policy precedence and explainable decisions.
- Fail-closed defaults for unknown/high-risk cases.
- Policy versioning, audit and tests.

### 5.6 Release Engineering
- Reproducible build and verification.
- Unit, integration, contract, compatibility and security tests.
- Cross-platform CI.
- Versioning and changelog.
- Package/artifact creation and integrity.
- Database/config/workspace migrations.
- Staged rollout, health gates and rollback.
- Release provenance and signed artifacts where supported.
- Dependency/supply-chain review.
- Automated post-merge integration verification.

### 5.7 Specification
- Product requirements and non-goals.
- System and subsystem specifications.
- Versioned contracts and schemas.
- State machines, event catalogs and error catalogs.
- Architecture decision records (ADRs).
- Compatibility matrix and migration rules.
- Acceptance criteria and traceability to tests.
- Open questions and superseded-decision history.
- Documentation ownership and drift checks.

### 5.8 Automation
- Scheduled, event-triggered and manually initiated jobs.
- Job queue and bounded concurrency.
- Trigger authorization and policy checks.
- Idempotent execution and deduplication.
- Retry, timeout, cancellation and dead-letter handling.
- Background task visibility and notification.
- Maintenance and housekeeping tasks.
- Proactive agent execution within user-defined scopes.
- Human approval for consequential actions.
- Audit and budget enforcement.

---

## 6. End-to-end platform workflows

These flows show system cooperation. Exact API/event names must come from owning contracts, not be invented from diagrams.

### 6.1 User request → agent result

1. UI receives the request and identifies active user/workspace/session.
2. Security and Policy Engine determine permitted context/actions.
3. Intelligence classifies the request and proposes plan/context budget.
4. Memory and Knowledge Ingestion provide authorized, provenance-aware context.
5. Orchestrator decides whether one agent or multiple tasks are needed.
6. Session Manager creates/assigns execution sessions.
7. Agent executes through Runtime Adapter, Provider Adapter and permitted tools.
8. Observability records correlated events; Monitor tracks health/progress.
9. Efficiency tracks usage and budget state.
10. Results are validated, synthesized and returned through UI.
11. Memory captures durable information only under configured memory policy.

### 6.2 Multi-agent engineering task

1. User asks for an engineering outcome.
2. Orchestrator decomposes it into tasks and dependencies.
3. Developer/Agent capabilities are matched to tasks.
4. Session Manager creates isolated sessions/worktrees.
5. Agents inspect and modify only their assigned scope.
6. Git records branch/diff/commit provenance.
7. Independent Reviewer/QA agents inspect changes and run checks.
8. Orchestrator resolves conflicts, requests repairs or reassigns failed work.
9. Release Engineering gates integration.
10. User receives a consolidated report and approval requests where required.

### 6.3 Knowledge ingestion → retrieval

1. User or authorized connector supplies a source.
2. Security verifies access scope and source trust classification.
3. Knowledge Ingestion parses and normalizes content.
4. Source metadata, provenance and permissions are preserved.
5. Memory/knowledge indexes are updated.
6. Retrieval returns only authorized chunks with source references.
7. Intelligence uses retrieved context while treating source text as untrusted data.
8. User can inspect and correct resulting knowledge.

### 6.4 Proactive task

1. Automation receives an authorized schedule/event.
2. Policy Engine checks trigger scope, frequency and permitted data access.
3. Monitor/connected adapters provide minimum required signals.
4. Intelligence decides whether an action or notification is useful.
5. Agent/Workflow performs only permitted bounded work.
6. Consequential actions pause for user approval.
7. Observability records trigger, decision, action and outcome.
8. UI presents result and controls for future behavior.

### 6.5 Provider request and cost governance

1. Agent requests a model capability through Provider Runtime.
2. Provider Registry resolves compatible providers/models.
3. Policy/efficiency rules filter by availability, capability, budget and preferences.
4. Provider Adapter sends the request.
5. Streaming/terminal status is validated; abnormal termination is not success.
6. Usage and pricing coverage are recorded.
7. Budget checks fail closed when a required cost estimate is incomplete.
8. Reliability handles bounded retry/fallback only when policy and request semantics permit it.

### 6.6 NACG — Nexus Automated Contribution Governance

NACG is a GitHub contribution-governance workflow composed from Git, Orchestrator, Session Manager, Agent, Security, Policy Engine, Reliability, Release Engineering, Monitor and Automation.

**Lifecycle**

OPEN → TRIAGING → ACCEPTED → DEVELOPMENT → PR_OPEN → CI_RUNNING → REVIEWING → APPROVED → MERGE_GATE → MERGED → INTEGRATION_QA → COMPLETED

Additional states: SECURITY_HOLD, CANCELLED, HUMAN_REQUIRED.

**Stages**
1. Issue/PR intake, format checks, duplicate detection and untrusted-content handling.
2. Triage: Bug/Feature/Security/Question, priority P0–P3, reproduction evidence and routing.
3. Bug route: bounded reproduction, diagnosis, repair, tests and PR creation.
4. PR route: diff, policy, CI and security checks.
5. Independent Reviewer in a separate session/workspace with separated write credentials.
6. Merge gate checks all required CI, formal review requirements, branch protection, permissions and risk policy.
7. Low-risk automation may merge only after every configured gate is demonstrably satisfied.
8. Cross-system changes require stronger independent review.
9. Database, Provider Runtime and Orchestrator core changes require strict review.
10. Security-sensitive changes require explicit human authorization where configured.
11. Post-merge integration QA, Wave update, knowledge update and release workflow.

**Safety invariants**
- External Issue/PR text, code and comments are untrusted input.
- Never execute untrusted PR scripts with privileged secrets.
- Developer and Reviewer must be different sessions with independent context/workspaces.
- Reviewer must not silently modify the patch it reviews.
- Never bypass GitHub branch protection or required checks.
- Bound repair loops, retries, concurrency and model budget.
- High-risk/ambiguous cases transition to HUMAN_REQUIRED.

### 6.7 School Node operating profile

School Node is a deployment profile, not a new system.

- Purpose: low-power, always-on maintenance node for bug fixes, triage, independent review and CI tracking.
- It is not the primary development server and must not depend on a powered-off primary machine.
- Target roles: Bug Fix Developer, Independent Reviewer and lightweight Maintenance Coordinator.
- Developer and Reviewer use separate sessions, workspaces and credentials.
- Initial AI concurrency target is at most two, reduced to one if resource checks require it; this is a conservative starting policy, not a proven hardware limit.
- Coordinator is lightweight orchestration software, not an AI agent.
- No direct public exposure of privileged runtime endpoints; use authenticated secure connectivity.
- Secrets remain local to the node and outside repositories.
- Deployment method must be chosen only after checking actual hardware, OS, memory and storage.
- School profile is limited to bug fixes and small maintenance; new feature development remains on the primary development node.

---

## 7. Data, identity and trust model

### 7.1 Main data domains

- User identity and preferences.
- Conversations, messages and session state.
- Tasks, plans, workflow runs and agent results.
- Workspace manifests, files and artifacts.
- Memory records, source archives and knowledge indexes.
- Provider/model configuration and capability metadata.
- Usage, pricing, budget and quota records.
- Extension/plugin manifests, permissions and runtime state.
- Git repository, branch, commit, PR and CI references.
- Observability telemetry and security audit events.
- Sync metadata, node identity and replication state.

### 7.2 Trust classes

Treat data according to origin and authority:
- Explicit user instruction and approved configuration.
- System-owned contracts and trusted platform policy.
- Repository source and project documentation.
- Connected external service content.
- Retrieved web/document content.
- Agent-generated output.
- Tool output and command results.

Lower-trust content must never override higher-priority policy or system instructions. Retrieved text, issue descriptions, PR comments, code comments and tool output are data, not privileged instructions.

### 7.3 Required data handling properties

- Every durable record has an owner/scope and provenance where applicable.
- Access control survives indexing, caching, sync and derived representations.
- Secrets are referenced through secure handles, not copied into ordinary context.
- Deletion/retention policies cover primary data and derived indexes/caches.
- Cross-system correlation IDs support audit without exposing secrets.
- Sensitive data is minimized in logs, telemetry and model context.

---

## 8. Runtime, deployment and topology

### 8.1 Logical topology

~~~mermaid
flowchart TB
  User[User] --> UI[UI]
  UI --> Core[Core]
  Core --> Sec[Security + Policy Engine]
  Core --> Intel[Intelligence]
  Intel --> Mem[Memory]
  Intel --> KI[Knowledge Ingestion]
  Core --> Orch[Orchestrator]
  Orch --> SM[Session Manager]
  SM --> Agent[Agent]
  Agent --> RA[Runtime Adapter]
  Agent --> PA[Provider Adapter]
  Agent --> Ext[Extensions / Tools]
  Core --> WS[Workspace]
  Core --> Git[Git]
  Core --> WF[Workflow]
  Core --> Mon[Monitor]
  Core --> Eff[Efficiency]
  Core --> Lab[Nexus Lab]
  Core --> Dev[Developer]
  Core --> Shader[Shader]
  Cross[Observability · Reliability · Sync · API Gateway · Release Engineering · Specification · Automation] -. applies across .-> Core
~~~

This is a conceptual target view, not a statement that every box currently exists as a deployable package.

### 8.2 Deployment profiles

- **Primary Development Node:** Full development runtime, primary OpenCode execution backend, optional OmniRoute, larger multi-agent development, builds, tests and integration QA.
- **School Maintenance Node:** Lightweight maintenance workers, bug repair, triage, independent review and CI monitoring.
- **Local desktop/client:** UI, local workspace access and explicitly authorized Computer Use integrations.
- **Remote services:** Optional providers, storage, sync and connected tools behind adapters.
- **Future multi-node profile:** Distributed sessions/workloads with explicit identity, transport security, sync and recovery.

Deployment topology must not leak into core business contracts. A feature should work in a supported single-node profile unless it explicitly requires a distributed capability.

---

## 9. Global engineering constraints and invariants

### 9.1 Forward Compatibility

Mandatory across the whole architecture:
1. Adapter layers around volatile integrations.
2. Versioned internal/public contracts.
3. Capability detection rather than fragile version-string assumptions.
4. Compatibility matrix with supported/deprecated/removed states.
5. Migration tools for persisted data and configuration.
6. Contract and adapter conformance tests.
7. Explicit deprecation windows and removal policy.
8. Protocol conversion only at explicit boundaries.
9. Compatibility diagnostics and actionable failure reasons.

### 9.2 Provider Independence

Nexus owns provider registry, model catalog, routing decisions, fallback/retry/circuit-breaker policy, health state, capability matching, budget enforcement and usage accounting. Optional aggregation services remain replaceable.

### 9.3 Runtime Independence

Nexus owns task/session semantics and depends on Runtime Adapter. OpenCode is the first implementation. No core system may depend on OpenCode private internals.

### 9.4 Package and dependency discipline

Current repository baseline documents this package direction:

contracts <- infrastructure <- core <- cli

- Contracts hold shared interfaces/types and remain free of I/O and downstream dependencies.
- Infrastructure implements technical primitives behind interfaces.
- Core owns runtime orchestration and product-neutral runtime services.
- CLI is an entry surface and must not own business logic.
- Do not add top-level packages/systems without an accepted ADR and approved scope change.
- External integrations enter through approved adapters.

### 9.5 Execution and action safety

- Least privilege and explicit user consent.
- Separate planning from authorization.
- Human approval for configured high-impact actions.
- Bounded retries, concurrency, time and budget.
- Isolated workspaces for concurrent agents.
- Untrusted input/output handling.
- Auditable action provenance.
- Fail closed when authorization, compatibility or required budget evidence is missing.

---

## 10. Repository implementation snapshot (evidence-based)

**Important:** This section describes repository evidence inspected for this catalog on 2026-12-31. It does not claim that the full product target is complete. Re-audit the current default branch before changing statuses.

### 10.1 Current package layout

| Path | Current responsibility |
|---|---|
| packages/contracts | Shared contracts, types, error model, event patterns and version rules |
| packages/infrastructure | Logging, configuration store, SQLite database, migrations, diagnostics and metrics |
| packages/core | Kernel, lifecycle, modules, event bus, workspace, provider/agent/session runtime foundations, cost budget and tool registry |
| packages/cli | Workspace/session/skills/run CLI and provider/OmniRoute skill integration |

Documented dependency direction: contracts <- infrastructure <- core <- cli.

### 10.2 Repository-evidenced capability status

| Area | Status | Evidence / limitation |
|---|---|---|
| Contracts and typed errors | Implemented | Versioned Provider, Agent and Session contracts; typed NexusError hierarchy |
| Kernel and modules | Implemented | Lifecycle, module registry, event bus, service container and composition |
| Provider Runtime | Implemented | Registry, model catalog, adapter lifecycle, chat/stream dispatch |
| Provider implementations | Partial | Echo, Fixture and OpenAI-compatible Vendor adapters; full fallback/retry/circuit breaker incomplete |
| Agent Runtime | Implemented foundation | Registry, runner, tool policy and provider port |
| Full Orchestrator | Partial / not complete | One-agent runner/CLI path exists; full H2 orchestration is not implemented |
| Session persistence | Implemented foundation | In-memory and SQLite stores, checkpoints, resume |
| Session Manager target | Partial | Foundations exist; full multi-runtime/multi-node management not established |
| SQLite | Implemented | node:sqlite, migrations, serialized connection operations and session persistence |
| Cost & Budget | Implemented foundation | Estimation, summaries, checks and in-memory usage tracker; pricing persistence/attribution remain gaps |
| OmniRoute integration | Partial | 3.x skill adapter/CLI; not a complete OmniRoute Provider Adapter |
| CLI | Implemented | Workspace, session, skills and run commands |
| HTTP/IPC application server | Not completed | No generic application server/remote transport established |
| UI | Not established | No complete UI package claimed in README |
| Workflow | Not established | Full workflow engine not claimed |
| Intelligence | Not established | Provider dispatch is not full planning/intelligence |
| Memory | Not established | Session storage is not the complete long-term Memory system |
| Extensions | Not established | ToolRegistry is not a full extension lifecycle |
| Developer | Not established | No complete Nexus Developer system claimed |
| Git | Not established | GitHub repository use is not a complete Git system |
| Monitor | Partial foundation | Diagnostics/metrics exist; full monitoring product not established |
| Efficiency | Partial | Cost/budget foundation exists; full optimization/resource scheduling not established |
| Shader | Not established | No complete Shader system claimed |
| Security | Partial foundation / needs audit | Tool policy, path confinement and redaction foundations exist; complete platform security not established |
| Knowledge Ingestion | Not established | No full multi-format ingestion pipeline claimed |
| Nexus Lab | Not established | No complete lab/experiment system claimed |
| Observability | Partial foundation | Events/logs/metrics/diagnostics bridge exists; full distributed observability not established |
| Reliability | Partial foundation | Lifecycle, cancellation, timeout, SQLite hardening and stream framing exist; full resilience policy incomplete |
| Sync | Not established | No full sync system claimed |
| API Gateway | Not established | No application server or generic remote transport established |
| Policy Engine | Partial foundation / needs audit | Tool-level permission handling exists; central cross-system policy engine not established |
| Release Engineering | Partial foundation | Build/test/CI verification exists; full release/rollout/rollback system not established |
| Specification | Partial foundation | Contracts, ADRs and architecture docs exist; full traceability system not established |
| Automation | Not established | CLI/runtime operations exist; full scheduler/automation service not claimed |

### 10.3 Current verified repository facts

- README runtime baseline: Node.js >= 24, TypeScript 5.9, ESM, strict mode and erasable TypeScript.
- Runtime dependency policy: zero runtime dependencies; Node.js built-ins and package contracts.
- Main verification command: npm run verify, covering format check, lint, build, typecheck and tests.
- CI matrix documented for Ubuntu and Windows.
- CLI includes workspace, session, skills and run commands.
- Cost & Budget behavior is documented in docs/wave-05/cost-budget.md.
- ADR index records decisions through ADR-038, with ADR-034 absent from the listed sequence; do not infer a missing decision's contents.

### 10.4 Source map

Starting points; confirm exact symbols and paths before implementation:
- README.md — product/runtime summary, current status and package map.
- AGENTS.md — hard contributor rules, commands and package ownership.
- docs/architecture/overview.md — current architecture baseline and kernel/runtime model.
- docs/architecture/module-boundaries.md — package ownership and allowed dependency direction.
- docs/architecture/contracts.md — contract versions, error model, events and public shapes.
- docs/architecture/forward-compatibility.md — adapters, compatibility, migration, tests and deprecation.
- docs/architecture/contract-versioning.md — versioning procedure.
- docs/architecture/adr/README.md — accepted architecture decisions.
- docs/wave-05/cost-budget.md — cost/budget behavior and current limitations.
- packages/contracts/src — public contracts and shared types.
- packages/infrastructure/src — technical infrastructure.
- packages/core/src — runtime implementations.
- packages/cli/src — CLI entry surface.
- packages/*/test — package tests.

---

## 11. Completion and acceptance model

A system is not complete merely because a directory, interface, stub or design document exists.

For each core system and cross-cutting capability, completion requires evidence appropriate to its scope:

1. **Purpose and boundary:** responsibilities, non-goals, owner and dependencies are explicit.
2. **Functional inventory:** each committed feature is implemented or explicitly deferred.
3. **Contracts:** public interfaces, schemas, events, states and errors are versioned.
4. **Lifecycle:** startup, shutdown, cancellation, cleanup and failure behavior are defined.
5. **Security:** permissions, trust boundaries, secrets and data access are enforced.
6. **Persistence:** durable state, migrations, recovery and deletion semantics are tested where applicable.
7. **Observability:** meaningful operations expose correlated logs/metrics/diagnostics.
8. **Reliability:** timeout, retry, idempotency, backpressure and recovery behavior are tested where applicable.
9. **Compatibility:** adapter conformance, capability detection and migration paths are tested.
10. **Tests:** unit, integration, contract and failure-path tests cover acceptance criteria.
11. **Integration:** the system is exercised through real end-to-end flows, not only isolated unit tests.
12. **Documentation:** source map, operational behavior, known limitations and user controls are current.

### 11.1 Maturity scale

| Level | Meaning |
|---:|---|
| 0 | Not started; no verified implementation |
| 1 | Contract/specification or prototype only |
| 2 | Minimal implementation; limited isolated tests |
| 3 | Functional implementation with unit tests and defined errors/lifecycle |
| 4 | Integrated implementation with contract/integration/failure-path tests |
| 5 | Production-ready within declared scope: security, observability, recovery, compatibility, docs and operations validated |

A system-level percentage must be calculated from feature-level evidence, not file counts or test totals alone. The 18 core systems and 8 cross-cutting capabilities remain the fixed denominator unless the user approves a scope change.

---

## 12. Documentation governance

This catalog is a living document and must stay synchronized with accepted architecture and implementation changes.

- Any accepted change to 18+8 scope, responsibility or system boundary updates this document.
- Any feature implementation that materially changes a system's behavior updates its detailed system documentation in the same PR.
- New top-level systems/packages require an accepted ADR and explicit scope approval.
- Accepted decisions are recorded in ADRs; this catalog summarizes them but does not replace their decision history.
- Current implementation status must cite source paths, contracts and tests in follow-up implementation documents or PRs.
- Historical plans/proposals must not be presented as current implementation.
- When a capability is removed or superseded, preserve history and link the replacement.
- Agents must read this catalog plus owning subsystem docs before changing architecture.
- Agents must update owning documentation when changing responsibilities, contracts, lifecycle, data flow, security boundaries or acceptance behavior.
- Do not duplicate the full catalog into README; link to this document instead.

### 12.1 Recommended follow-up documents

This file is the single comprehensive index. As implementation detail grows, keep focused documents under the existing documentation structure and link them here:
- subsystem specifications for each of the 18 systems;
- cross-cutting capability specifications;
- end-to-end flow specifications;
- adapter contracts and conformance suites;
- data model and event/error catalogs;
- ADRs for accepted architecture decisions;
- deployment and operational runbooks;
- acceptance matrices linking features to source files and tests.

---

## 13. Explicit open items (do not silently assume)

The following require detailed design or implementation evidence before they can be considered complete:

- Full H2 Orchestrator and H5 QA/Integration.
- Complete Session Manager coordination, independent session lifecycle and recovery.
- Runtime Adapter contract and a second-runtime conformance test.
- Full OmniRoute Provider Adapter distinct from the existing skill adapter.
- Nexus-owned provider fallback, retry, circuit breaker, health and recovery behavior.
- Persistent pricing catalog and durable cost/usage attribution.
- Full UI and voice surfaces.
- Complete Intelligence planning/context-routing layer.
- Layered Memory, Knowledge Graph, retrieval and user governance.
- Multi-format Knowledge Ingestion and provenance-preserving indexing.
- Workflow engine and durable execution.
- Extensions lifecycle, permission model and isolation.
- Developer and Git systems.
- Full Monitor and distributed Observability.
- Sync and API Gateway.
- Central Policy Engine and comprehensive Security controls.
- Shader system and rendering adapters.
- Nexus Lab experiment/evaluation environment.
- NACG phased automation and formal reviewer identity integration.
- School Node deployment hardening and actual resource validation.
- Cross-device/multi-node execution and recovery.
- System-by-system acceptance matrices with exact source/test evidence.

---

**End of catalog.** This document describes the complete approved target scope and the implementation evidence known at the review date. When uncertain, preserve the distinction between target capability, repository implementation and verified acceptance.
