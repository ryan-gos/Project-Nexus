# Project Nexus — Full System Specifications

> Status: Detailed target specification set
> Architecture baseline: 18 core systems + 8 cross-cutting capabilities
> Companion: [Complete System & Capability Catalog](../architecture/PROJECT-NEXUS-SYSTEM-CATALOG.md)

## Purpose

This directory turns the approved system catalog into implementation-oriented specifications. The catalog defines approved scope and responsibility boundaries. These specifications define expected behavior, contracts, data ownership, lifecycle, safety, failure handling and acceptance criteria.

These are target specifications, not claims that every capability is implemented. Implementation status must be backed by repository evidence.

## Document map

| Document | Coverage |
|---|---|
| [Core Product Systems](CORE-PRODUCT-SYSTEMS.md) | Core, UI, Workspace, Agent, Workflow, Intelligence, Memory |
| [Platform and Engineering Systems](PLATFORM-AND-ENGINEERING-SYSTEMS.md) | Extensions, Developer, Git, Monitor, Efficiency, Shader, Security |
| [Knowledge, Experimentation and Orchestration](KNOWLEDGE-ORCHESTRATION-SYSTEMS.md) | Knowledge Ingestion, Nexus Lab, Orchestrator, Session Manager |
| [Cross-Cutting Capabilities](CROSS-CUTTING-CAPABILITIES.md) | Observability, Reliability, Sync, API Gateway, Policy Engine, Release Engineering, Specification, Automation |
| [UI/UX Detailed Specification](UI-UX-DETAILED-SPECIFICATION.md) | Product shell, conversation, workspace, agents, workflows, memory, providers, cost, extensions, developer, security, accessibility and UX acceptance |
| [Adapter Architecture Specification](ADAPTER-ARCHITECTURE-SPECIFICATION.md) | Runtime, Provider, MCP, Plugin, Storage, UI and Browser adapters; Browser DOM/Visual/Code/Runtime sub-adapters |
| [Implementation plan and evidence](../planning/IMPLEMENTATION-ROADMAP.md) | Evidence-backed 18-system, 8-capability, 7-adapter matrices, dependency map, Wave plan, ADR register, validation and documentation drift at `c6f6daf` (planning, not an implementation claim) |
| [UI Component and Interaction Contracts](UI-COMPONENT-AND-INTERACTION-SPECIFICATION.md) | Component-level contracts, props/intents, event reconciliation, keyboard/accessibility and UX states |
| [Agent and Tool Execution Protocol](AGENT-TOOL-EXECUTION-SPECIFICATION.md) | Agent descriptors, task envelopes, lifecycle, tool invocation, retries, checkpoints and results |
| [Provider Registry, Routing and Cost](PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md) | Provider/model registry, capability matching, routing, fallback, circuit breakers, streaming and budgets |
| [Memory Data Model and Retrieval](MEMORY-DATA-MODEL-AND-RETRIEVAL-SPECIFICATION.md) | Canonical memory records, graph relations, write/retrieval pipelines, conflicts, deletion and privacy |
| [NACG and School Node Operations](NACG-AND-SCHOOL-NODE-OPERATIONS-SPECIFICATION.md) | Contribution lifecycle, independent review, CI/merge gates, remote maintenance node and security |
| [API and Internal Contracts](API-AND-INTERNAL-CONTRACT-SPECIFICATION.md) | API inventory, request/response envelopes, errors, authorization, idempotency, streaming and compatibility |
| [Event Model and Message Bus](EVENT-MODEL-AND-MESSAGE-BUS-SPECIFICATION.md) | Event envelope, domain catalogue, delivery, ordering, replay, schema evolution and recovery |
| [Persistence, Database and Migration](PERSISTENCE-DATABASE-AND-MIGRATION-SPECIFICATION.md) | Logical entity inventory, ownership, transactions, migrations, backup, restore and retention |
| [Test Strategy and Release Acceptance](TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md) | Test pyramid, evidence, traceability, security gates, platform matrix and release criteria |
| [Deployment Topology and Operations](DEPLOYMENT-TOPOLOGY-AND-OPERATIONS-SPECIFICATION.md) | Node roles, trust zones, control/execution planes, upgrades, recovery and runbooks |
| [Workflow Engine and Scheduling](WORKFLOW-ENGINE-AND-SCHEDULING-SPECIFICATION.md) | Workflow schema, validation, execution, scheduling, retries, compensation and observability |
| [Knowledge Ingestion Pipeline](KNOWLEDGE-INGESTION-PIPELINE-SPECIFICATION.md) | Source classes, extraction, chunking, indexing, incremental updates, security and quality |
| [Security Threat Model and Policy](SECURITY-THREAT-MODEL-AND-POLICY-SPECIFICATION.md) | Assets, trust boundaries, threat classes, policy decisions, least privilege and incident response |
| [Sync and Conflict Resolution](SYNC-AND-CONFLICT-RESOLUTION-SPECIFICATION.md) | Entity sync classes, versioning, merge policies, tombstones, offline queues and reconnect |
| [Observability and Reliability](OBSERVABILITY-AND-RELIABILITY-SLO-SPECIFICATION.md) | Logs/metrics/traces, correlation, SLO framework, alerts, resilience and recovery objectives |
| [Extension Lifecycle and Trust](EXTENSION-LIFECYCLE-AND-TRUST-SPECIFICATION.md) | Manifest, install/enable/update/revoke lifecycle, permissions, isolation and rollback |
| [Developer and Git Workspace](DEVELOPER-GIT-WORKSPACE-SPECIFICATION.md) | Worktrees, change provenance, parallel conflict handling, CI evidence, PR lifecycle and cleanup |
| [Shader System and Rendering](SHADER-SYSTEM-AND-RENDERING-SPECIFICATION.md) | Backend capabilities, compilation lifecycle, resource safety, visual correctness and fallback |
| [Orchestrator and Session Manager](ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION.md) | Task DAG, decomposition, scheduling, session lifecycle, inter-agent messaging and recovery |
| [Intelligence and Multimodal Context](INTELLIGENCE-CONTEXT-AND-MULTIMODAL-SPECIFICATION.md) | Context assembly, budgeting, trust labels, multimodal handling, voice, image and video |
| [Nexus Lab Experimentation](NEXUS-LAB-EXPERIMENTATION-SPECIFICATION.md) | Experiment lifecycle, reproducibility, evaluation, isolation, budgets and promotion gates |
| [Unified Command and Automation](UNIFIED-COMMAND-AUTOMATION-SPECIFICATION.md) | Command descriptors, discovery, triggers, automation lifecycle, approvals and loop prevention |
| [Requirements Traceability and Coverage](REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md) | Requirement groups for all 18+8 systems, adapters and implementation evidence gates |
| [ADR Backlog and Decision Records](ADR-BACKLOG-AND-DECISION-RECORDS.md) | Prioritized unresolved architecture decisions, evaluation rules and ADR lifecycle |
| [Contract Schema Templates and Validation](CONTRACT-SCHEMA-TEMPLATES-AND-VALIDATION.md) | Schema authoring rules, field semantics, state machines, compatibility and validation pipeline |

## Coverage checklist

### 18 core systems
- [x] Core
- [x] UI
- [x] Workspace
- [x] Agent
- [x] Workflow
- [x] Intelligence
- [x] Memory
- [x] Extensions
- [x] Developer
- [x] Git
- [x] Monitor
- [x] Efficiency
- [x] Shader
- [x] Security
- [x] Knowledge Ingestion
- [x] Nexus Lab
- [x] Orchestrator
- [x] Session Manager

### 8 cross-cutting capabilities
- [x] Observability
- [x] Reliability
- [x] Sync
- [x] API Gateway
- [x] Policy Engine
- [x] Release Engineering
- [x] Specification
- [x] Automation

## Requirement strength

- MUST / MUST NOT: mandatory behavior or invariant.
- SHOULD / SHOULD NOT: expected default; deviations require documented rationale.
- MAY: optional capability.
- Target specification: approved intended behavior, not necessarily implemented.
- Open decision: unresolved choice requiring ADR or explicit approval before becoming binding.

## Required next-level artifacts

System specifications define required domains, but implementation still needs versioned interface contracts, schemas, state transition tables, threat models, ADRs, test plans and deployment runbooks where applicable. These are subordinate artifacts, not new top-level systems.

For each implementation slice, maintain traceability:

Requirement ID → System/Adapter Contract → Implementation → Test → CI Evidence → Release

A requirement is not complete merely because its documentation exists.

## Architecture constraints

1. Preserve exactly 18 core systems and 8 cross-cutting capabilities unless the user explicitly approves a change.
2. Unified Command System remains cross-cutting, not a new core system.
3. Forward Compatibility remains a global principle, not an additional system.
4. NACG and School Node remain capabilities/deployment profiles composed from existing systems.
5. Runtime Adapter and Provider Adapter preserve Runtime Independence and Provider Independence.
6. OmniRoute remains optional/replaceable; Nexus owns provider registry, routing, fallback, retry, circuit breaker, health and budget governance.
7. Adapters use versioned contracts, capability detection, compatibility matrices, migration support, contract tests and deprecation policy.
8. Security and Policy Engine are authoritative for permission decisions; UI and agent-generated text cannot grant privileges.
9. External content and tool output are untrusted data.
10. The catalog remains the canonical inventory; this directory provides deeper behavior specifications.

## Open decisions register

Resolve through ADRs before corresponding implementation becomes binding:
- Exact UI framework, routing library, component package and platform matrix.
- Workflow graph serialization and expression language.
- Policy language and policy distribution/cache model.
- Durable storage engines and multi-node consistency guarantees.
- Sync conflict strategy per entity class.
- API transport mix (HTTP, SSE, WebSocket or other) per use case.
- Sandbox technology per deployment platform.
- Telemetry backend and retention defaults.
- Shader backend/language matrix and GPU fallback guarantees.
- Memory embedding/index strategy and model portability constraints.
- Runtime checkpoint/resume guarantees per Runtime Adapter.
- Extension signing/trust-root and marketplace governance.
- Release signing and key custody.

Implementation may choose local, reversible, adapter-contained options and record ADRs. It must not silently change a frozen architecture invariant.
