# Project Nexus — Requirements Traceability and Coverage Matrix

> This matrix establishes stable requirement groups. Detailed child IDs are added as implementation slices are approved. A checked document row means specification coverage exists, not implementation completion.

## 1. Status vocabulary

- SPECIFIED: target behavior documented.
- ADR_REQUIRED: implementation choice remains open.
- IMPLEMENTED: repository code evidence exists.
- TESTED: automated/manual evidence is linked to an exact revision.
- ACCEPTED: acceptance criteria and required review are satisfied.

Do not infer IMPLEMENTED, TESTED or ACCEPTED from SPECIFIED.

## 2. Core system coverage

| Requirement group | Owner | Specification | Minimum implementation evidence |
| --- | --- | --- | --- |
| CORE | Core | CORE-PRODUCT-SYSTEMS.md | bootstrap/config lifecycle, service registry, health and upgrade tests |
| UI | UI | UI-UX-DETAILED-SPECIFICATION.md; UI-COMPONENT-AND-INTERACTION-SPECIFICATION.md | critical journeys, component contracts, accessibility and state reconciliation |
| WORKSPACE | Workspace | CORE-PRODUCT-SYSTEMS.md; DEVELOPER-GIT-WORKSPACE-SPECIFICATION.md | workspace isolation, scope enforcement and lifecycle tests |
| AGENT | Agent | AGENT-TOOL-EXECUTION-SPECIFICATION.md | descriptor validation, task lifecycle, tool invocation and delegation tests |
| WORKFLOW | Workflow | WORKFLOW-ENGINE-AND-SCHEDULING-SPECIFICATION.md | immutable versions, graph validation, scheduler and recovery tests |
| INTELLIGENCE | Intelligence | INTELLIGENCE-CONTEXT-AND-MULTIMODAL-SPECIFICATION.md | context manifest, budget/truncation and modality preservation tests |
| MEMORY | Memory | MEMORY-DATA-MODEL-AND-RETRIEVAL-SPECIFICATION.md | provenance, scope isolation, conflict, retrieval and deletion tests |
| EXTENSIONS | Extensions | EXTENSION-LIFECYCLE-AND-TRUST-SPECIFICATION.md | manifest validation, permission lifecycle, isolation and rollback tests |
| DEVELOPER | Developer | DEVELOPER-GIT-WORKSPACE-SPECIFICATION.md | isolated workspaces, diff provenance and protected user changes |
| GIT | Git | DEVELOPER-GIT-WORKSPACE-SPECIFICATION.md; NACG-AND-SCHOOL-NODE-OPERATIONS-SPECIFICATION.md | exact-SHA checks, review freshness and branch-protection tests |
| MONITOR | Monitor | OBSERVABILITY-AND-RELIABILITY-SLO-SPECIFICATION.md | correlated signals, alert rules and redaction tests |
| EFFICIENCY | Efficiency | PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md | pricing provenance, atomic reservation and reconciliation tests |
| SHADER | Shader | SHADER-SYSTEM-AND-RENDERING-SPECIFICATION.md | backend detection, rendering tests and non-shader fallback |
| SECURITY | Security | SECURITY-THREAT-MODEL-AND-POLICY-SPECIFICATION.md | authorization, injection, secret handling and audit tests |
| KNOWLEDGE_INGESTION | Knowledge Ingestion | KNOWLEDGE-INGESTION-PIPELINE-SPECIFICATION.md | extraction coverage, provenance, indexing and deletion tests |
| NEXUS_LAB | Nexus Lab | NEXUS-LAB-EXPERIMENTATION-SPECIFICATION.md | reproducible experiment records, budget isolation and promotion gates |
| ORCHESTRATOR | Orchestrator | ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION.md | DAG scheduling, conflict control, result aggregation and reassignment tests |
| SESSION_MANAGER | Session Manager | ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION.md | lifecycle, reconnect, event replay and recovery tests |

## 3. Cross-cutting coverage

| Requirement group | Owner | Specification | Minimum implementation evidence |
| --- | --- | --- | --- |
| OBSERVABILITY | Observability | OBSERVABILITY-AND-RELIABILITY-SLO-SPECIFICATION.md | trace propagation, metrics, alerting and privacy tests |
| RELIABILITY | Reliability | OBSERVABILITY-AND-RELIABILITY-SLO-SPECIFICATION.md; TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md | fault injection, recovery, idempotency and restore drills |
| SYNC | Sync | SYNC-AND-CONFLICT-RESOLUTION-SPECIFICATION.md | offline/reconnect, conflict, tombstone and permission-revocation tests |
| API_GATEWAY | API Gateway | API-AND-INTERNAL-CONTRACT-SPECIFICATION.md | authentication, schema, rate-limit and request-correlation tests |
| POLICY_ENGINE | Policy Engine | SECURITY-THREAT-MODEL-AND-POLICY-SPECIFICATION.md | ALLOW/DENY/REQUIRE_APPROVAL conformance and revocation tests |
| RELEASE_ENGINEERING | Release Engineering | TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md; DEPLOYMENT-TOPOLOGY-AND-OPERATIONS-SPECIFICATION.md | artifact provenance, release gate, migration and rollback evidence |
| SPECIFICATION | Specification | API-AND-INTERNAL-CONTRACT-SPECIFICATION.md; EVENT-MODEL-AND-MESSAGE-BUS-SPECIFICATION.md | schema lint, compatibility tests and traceability completeness |
| AUTOMATION | Automation | UNIFIED-COMMAND-AUTOMATION-SPECIFICATION.md | trigger authentication, idempotency, loop and kill-switch tests |

## 4. Adapter coverage

| Adapter | Contract specification | Required conformance |
| --- | --- | --- |
| Runtime | ADAPTER-ARCHITECTURE-SPECIFICATION.md | lifecycle, streaming, cancellation, recovery and scope confinement |
| Provider | ADAPTER-ARCHITECTURE-SPECIFICATION.md; PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md | capability, protocol, multimodal, usage and abnormal EOF |
| MCP | ADAPTER-ARCHITECTURE-SPECIFICATION.md | negotiation, schema, permissions, timeout and reconnect |
| Plugin | ADAPTER-ARCHITECTURE-SPECIFICATION.md; EXTENSION-LIFECYCLE-AND-TRUST-SPECIFICATION.md | compatibility, isolation, revocation and rollback |
| Storage | ADAPTER-ARCHITECTURE-SPECIFICATION.md; PERSISTENCE-DATABASE-AND-MIGRATION-SPECIFICATION.md | transactions, migration, backup/restore and deletion |
| UI | ADAPTER-ARCHITECTURE-SPECIFICATION.md; UI-COMPONENT-AND-INTERACTION-SPECIFICATION.md | semantic/accessibility, responsive behavior and event reconciliation |
| Browser | ADAPTER-ARCHITECTURE-SPECIFICATION.md | DOM/visual distinction, tab lifecycle, origin and download policy |

## 5. Completion evidence template

For each requirement, record: requirement ID; spec version; implementation PR/commit; owner; tests; exact test SHA; CI run; review records; known limitations; rollout/rollback plan; acceptance decision and date.

A requirement cannot be marked complete if any mandatory evidence is missing or tied to a stale revision.
