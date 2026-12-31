# ADR register — open questions, impact and source

> This register tracks open architecture decisions, their impact and source evidence. It deliberately does not preselect technologies without evidence.
>
> **ID numbering rule:** Accepted ADR IDs (ADR-001 … ADR-038) are frozen in `docs/architecture/adr/README.md` and MUST NOT be reused. Provisional backlog IDs from `docs/specifications/ADR-BACKLOG-AND-DECISION-RECORDS.md` collide with accepted IDs; they are referenced here only by their provisional title or by non-colliding `OPEN-*` issue keys. No provisional ID is treated as accepted or authoritative.

## 1. Accepted-ADR crosswalk (frozen IDs, not open)

The following accepted ADRs already decide areas the backlog lists under colliding IDs:

| Backlog provisional ID (title) | Collision with accepted ADR | Accepted decision (source: `docs/architecture/adr/README.md`) | Remaining open question |
| --- | --- | --- | --- |
| ADR-001 Persistence backend and transaction model | **Collides** with accepted ADR-001 (Contracts-first monorepo) | ADR-003: SQLite through `node:sqlite` behind `Database` abstraction (accepted) | Transaction model / migration detail boundaries only — subordinate, not a new top-level ADR |
| ADR-002 API transport and streaming protocol | **Collides** with accepted ADR-002 (Zero runtime deps, Node 24, ESM) | ADR-028 Stream framing; ADR-030 SSE transport (accepted) | API transport mix (HTTP/SSE/WebSocket per use case) still open |
| ADR-003 Internal event delivery and durability | **Collides** with accepted ADR-003 (SQLite behind Database) | ADR-029 Observability bridge (accepted); domain event catalogue specified | Outbox/inbox and durable replay choices still open |
| ADR-004 Identity, authentication and secret storage | **Collides** with accepted ADR-004 (Versioned contracts) | No accepted identity/auth/secret ADR yet | Identity, authN, secret storage, rotation still open |
| ADR-005 Policy representation and evaluation | **Collides** with accepted ADR-005 (Unified NexusError) | No accepted policy ADR yet | Policy language, evaluation, caching, revocation still open |
| ADR-006 Runtime Adapter OpenCode contract mapping | **Collides** with accepted ADR-006 (Adapter abstractions) | ADR-017 Agent runtime provider port (accepted) | OpenCode lifecycle/session/event/checkpoint mapping still open |
| ADR-007 Provider Adapter canonical schema | **Collides** with accepted ADR-007 (Explicit kernel lifecycle) | ADR-033 Vendor provider adapter; ADR-031 conformance kit (accepted) | Canonical request/response/event schema still open |
| ADR-008 Workspace isolation and execution sandbox | **Collides** with accepted ADR-008 (Versioned config) | No accepted sandbox ADR yet | OS/filesystem/network boundaries, resource limits still open |
| ADR-009 UI framework and platform baseline | **Collides** with accepted ADR-009 (Provider runtime contract baseline) | No accepted UI framework ADR yet | Accessibility, responsive design, desktop/mobile matrix still open |

## 2. Open decision register (non-colliding keys)

| Key | Decision | Required evaluation | Impact | Source |
| --- | --- | --- | --- | --- |
| OPEN-PERSISTENCE-TXN | Persistence transaction model and migration detail | workload, concurrency, migration, backup/restore, portability | Core, Monitor, Efficiency, Security | `docs/specifications/PERSISTENCE-DATABASE-AND-MIGRATION-SPECIFICATION.md` §1–10; `OBSERVABILITY-AND-RELIABILITY-SLO-SPECIFICATION.md` §1–9 |
| OPEN-API-TRANSPORT | API transport mix and streaming protocol per use case | browser/client support, reconnect, cancellation, proxy compatibility | API Gateway, UI, Workflow, Orchestrator, Session Manager | `docs/specifications/API-AND-INTERNAL-CONTRACT-SPECIFICATION.md` §1–10; `EVENT-MODEL-AND-MESSAGE-BUS-SPECIFICATION.md` §1–9 |
| OPEN-EVENT-DURABILITY | Internal event delivery and durability (outbox/inbox) | ordering, replay, outbox/inbox, deployment complexity | Core, Orchestrator, Session Manager, Monitor | `docs/specifications/EVENT-MODEL-AND-MESSAGE-BUS-SPECIFICATION.md` §1–9; `CORE-PRODUCT-SYSTEMS.md` §2 |
| OPEN-IDENTITY | Identity, authentication and secret storage | threat model, local/remote deployment, rotation and recovery | Security, Policy Engine, API Gateway, Provider Independence | `docs/specifications/SECURITY-THREAT-MODEL-AND-POLICY-SPECIFICATION.md` §1–11; `API-AND-INTERNAL-CONTRACT-SPECIFICATION.md` §1–10 |
| OPEN-POLICY | Policy representation and evaluation | expressiveness, determinism, caching, audit and revocation | Security, Policy Engine, Orchestrator, Session Manager, API Gateway | `docs/specifications/SECURITY-THREAT-MODEL-AND-POLICY-SPECIFICATION.md` §1–11; `ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION.md` §1–10 |
| OPEN-RUNTIME-MAP | Runtime Adapter initial OpenCode contract mapping | lifecycle, session identity, event model, cancellation and capability gaps | Agent, Orchestrator, Session Manager, Intelligence | `docs/specifications/AGENT-TOOL-EXECUTION-SPECIFICATION.md` §1–5; `ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION.md` §1–10 |
| OPEN-PROVIDER-SCHEMA | Provider Adapter canonical request/response/event schema | multimodal preservation, tool calls, errors, usage and protocol evolution | Provider Independence, Intelligence, Efficiency | `docs/planning/OPEN-PROVIDER-SCHEMA-EVALUATION.md`; `docs/planning/PROVIDER-PROTOCOL-VALIDATION-MATRIX.md`; `docs/specifications/PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md` §1–10; `INTELLIGENCE-CONTEXT-AND-MULTIMODAL-SPECIFICATION.md` §1–10 |
| OPEN-SANDBOX | Workspace isolation and execution sandbox | OS support, filesystem/network boundaries, resource limits | Core, Workspace, Security, Developer | `docs/specifications/CORE-PRODUCT-SYSTEMS.md` §2; `DEVELOPER-GIT-WORKSPACE-SPECIFICATION.md` §1–5 |
| OPEN-UI-FRAMEWORK | UI framework and platform baseline | accessibility, responsive design, desktop/mobile, ecosystem longevity | UI, Workspace, Agent, Workflow, Memory, Orchestrator, Session Manager | `docs/specifications/UI-UX-DETAILED-SPECIFICATION.md` §1–3; `UI-COMPONENT-AND-INTERACTION-SPECIFICATION.md` §1–5 |
| OPEN-MEMORY-INDEX | Memory indexing and embedding strategy | multilingual retrieval, cost, privacy, rebuild and model portability | Memory, Knowledge Ingestion, Intelligence | `docs/specifications/MEMORY-DATA-MODEL-AND-RETRIEVAL-SPECIFICATION.md` §1–10; `KNOWLEDGE-INGESTION-PIPELINE-SPECIFICATION.md` §1–10 |
| OPEN-KNOWLEDGE-PIPELINE | Knowledge extraction/OCR pipeline | format coverage, fidelity, resource bounds and provenance | Knowledge Ingestion, Memory, Intelligence | `docs/specifications/KNOWLEDGE-INGESTION-PIPELINE-SPECIFICATION.md` §1–10 |
| OPEN-WORKFLOW-MODEL | Workflow definition serialization and expression model | versioning, determinism, safety and bounded iteration | Workflow, Orchestrator, Intelligence | `docs/specifications/WORKFLOW-ENGINE-AND-SCHEDULING-SPECIFICATION.md` §1–10 |
| OPEN-SYNC-CONFLICT | Sync conflict strategy per entity class | offline support, user data loss risk and causal metadata | Sync, Memory, Knowledge Ingestion, Orchestrator, Session Manager | `docs/specifications/SYNC-AND-CONFLICT-RESOLUTION-SPECIFICATION.md` §1–10 |
| OPEN-EXTENSION-SANDBOX | Extension sandbox and package trust | platform support, permission broker, signing and revocation | Extensions, Developer, Security | `docs/specifications/EXTENSION-LIFECYCLE-AND-TRUST-SPECIFICATION.md` §1–10 |
| OPEN-OBSERVABILITY-BACKEND | Observability backend and retention | cost, cardinality, privacy and offline deployments | Monitor, Core, Orchestrator, Session Manager, Security | `docs/specifications/OBSERVABILITY-AND-RELIABILITY-SLO-SPECIFICATION.md` §1–9 |
| OPEN-ARTIFACT-STORAGE | Artifact/object storage and content addressing | large files, deduplication, integrity and retention | Memory, Knowledge Ingestion, Orchestrator, Session Manager | `docs/specifications/MEMORY-DATA-MODEL-AND-RETRIEVAL-SPECIFICATION.md` §1–10 |
| OPEN-SEARCH-BACKEND | Search/index backend | query patterns, authorization filters, update lag and rebuild | Memory, Knowledge Ingestion, Intelligence | `docs/specifications/MEMORY-DATA-MODEL-AND-RETRIEVAL-SPECIFICATION.md` §1–10 |
| OPEN-BROWSER-BACKEND | Browser automation backend and isolation | DOM/visual support, browser profiles, downloads and credential safety | Extensions, Developer, Security | `docs/specifications/EXTENSION-LIFECYCLE-AND-TRUST-SPECIFICATION.md` §1–10 |
| OPEN-SHADER-MATRIX | Shader language/backend matrix | supported platforms, compiler maturity, fallback and reproducibility | Shader, UI, Workspace, Agent, Workflow, Memory, Orchestrator, Session Manager | `docs/specifications/SHADER-SYSTEM-AND-RENDERING-SPECIFICATION.md` §1–8 |
| OPEN-RELEASE-SIGNING | Release signing and key custody | reproducible artifacts, key rotation and recovery | Release Engineering, Security | `docs/specifications/TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md` §1–10 |
| OPEN-NODE-CONNECTIVITY | Node discovery and secure remote connectivity | authentication, NAT traversal, revocation and exposure | NACG, Security, Orchestrator, Session Manager | `docs/specifications/NACG-AND-SCHOOL-NODE-OPERATIONS-SPECIFICATION.md` §1–11 |
| OPEN-NOTIFICATIONS | Notification delivery and user preference model | delivery guarantees, privacy and quiet hours | UI, Workspace, Agent, Workflow, Memory, Orchestrator, Session Manager | `docs/specifications/UI-UX-DETAILED-SPECIFICATION.md` §1–3 |
| OPEN-VOICE | Voice/audio processing boundaries | latency, consent, retention, local/cloud processing | Intelligence, UI, Workspace, Agent, Workflow, Memory, Orchestrator, Session Manager | `docs/specifications/INTELLIGENCE-CONTEXT-AND-MULTIMODAL-SPECIFICATION.md` §1–10 |
| OPEN-LAB-EVAL | Experiment evaluation harness | reproducibility, datasets, model drift and cost | Nexus Lab, Intelligence, Memory, Knowledge Ingestion | `docs/specifications/NEXUS-LAB-EXPERIMENTATION-SPECIFICATION.md` §1–10 |
| OPEN-LOCALIZATION | Localization and language fallback | resource format, runtime switching and RTL support | UI, Workspace, Agent, Workflow, Memory, Orchestrator, Session Manager | `docs/specifications/UI-UX-DETAILED-SPECIFICATION.md` §1–3 |

## 3. Decision evaluation rules

Compare at least two viable options where practical. Evaluate:
- Security and privacy implications.
- Functional fit and capability gaps.
- Runtime/provider/storage independence.
- Forward compatibility and migration burden.
- Reliability and failure recovery.
- Resource use on primary and constrained maintenance nodes.
- Development and maintenance cost.
- License and supply-chain risk.
- Testability and operational complexity.

Do not choose a technology solely because it is popular or already installed. Record rejected options and why.

## 4. Required ADR template

Each ADR must include:
1. Title, ID, status, owner and date.
2. Context and problem statement.
3. Frozen constraints and non-goals.
4. Options considered.
5. Evaluation criteria and evidence.
6. Decision and rationale.
7. Security/privacy analysis.
8. Compatibility and migration plan.
9. Operational consequences and failure modes.
10. Testing and acceptance criteria.
11. Rollback or supersession strategy.
12. References and implementation follow-up.

## 5. Current status

All listed open decisions are OPEN until an explicit accepted ADR is committed. This backlog is not permission to delay safe implementation work that does not depend on the unresolved choice. Use adapters and temporary reversible defaults where appropriate.
