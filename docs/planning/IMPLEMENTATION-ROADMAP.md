# Project Nexus — Implementation Roadmap

Baseline: commit `c6f6daf`. Sources: `README.md`, `AGENTS.md`, `docs/specifications/`, `docs/architecture/`. Status vocabulary: IMPLEMENTED / PARTIAL / SPEC_ONLY / NOT_STARTED / BLOCKED / ADR_REQUIRED. Specification coverage is not implementation completion (`docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md`).

## 1. Executive scope

Project Nexus is a contract-first, modular runtime for composing agents, providers, sessions and workspaces behind stable interfaces. Approved scope is exactly **18 core systems + 8 cross-cutting capabilities + 7 adapter families** (`docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md` coverage checklist). This roadmap sequences against that frozen 18+8+7 matrix without adding new top-level systems, packages or runtime dependencies unless an accepted ADR and scope change approve it (`AGENTS.md` rules 1, 10).

**What is real today:** Wave 05 foundation — contracts/errors, kernel/modules, provider runtime, agent runtime, session management (in-memory + SQLite), SQLite migrations, cost budget, OmniRoute skill adapter, CLI. Core, Workspace, Agent, Session Manager, Monitor, Efficiency and Security have working slices but are PARTIAL against their target specs; UI, Workflow, Intelligence, Memory, Extensions, Developer, Git, Shader, Knowledge Ingestion, Nexus Lab and Orchestrator are SPEC_ONLY or ADR_REQUIRED against `docs/specifications/`.

**This roadmap delivers:** A dependency-ordered path from the Wave 05 foundation to the target specs with release gates and rollback strategies. It makes no acceptance claims; all status values are baseline references at `c6f6daf`.

## 2. Baseline status

| Area | Status | Primary gap |
| --- | --- | --- |
| Core | PARTIAL | full contract/health semantics, shutdown work-drain |
| Workspace | PARTIAL | project registry, context provenance, remote resources |
| Agent | PARTIAL | full descriptor/IO validation, portable checkpoints, provenance |
| Session Manager | PARTIAL | leases, disconnect recovery, ownership isolation |
| Provider | PARTIAL | fallback/circuit breaker, full modality/policy preservation |
| Monitor | PARTIAL | correlated end-to-end visibility, alerts, retention |
| Efficiency | PARTIAL | durable usage/pricing provenance, atomic reservations |
| Security | PARTIAL | identity, authorization, secrets, audit authority |
| UI | SPEC_ONLY | no graphical UI evidenced; CLI is not UI |
| Workflow | SPEC_ONLY | versioned graph validation, scheduler, durable recovery |
| Intelligence | SPEC_ONLY | intent/risk classification, budget-aware planning |
| Memory | SPEC_ONLY | canonical memory records, graph retrieval, deletion propagation |
| Extensions | SPEC_ONLY | manifest validation, permission lifecycle, isolation, rollback |
| Developer | SPEC_ONLY | scoped editing, provenance/rollback tied to exact revision |
| Git | SPEC_ONLY | exact-SHA checks, review freshness, branch-protection gates |
| Shader | SPEC_ONLY | backend discovery, validation/compiler pipeline, fallback |
| Knowledge Ingestion | SPEC_ONLY | format extraction, canonical blocks, incremental indexing |
| Nexus Lab | SPEC_ONLY | experiment snapshots, evaluation, promotion gates |
| Orchestrator | SPEC_ONLY | durable DAG, delegation, conflict integration, reassignment |

Cross-cutting: Observability PARTIAL; Reliability PARTIAL; Sync ADR_REQUIRED; API Gateway ADR_REQUIRED; Policy Engine ADR_REQUIRED; Release Engineering PARTIAL; Specification PARTIAL; Automation SPEC_ONLY.

Adapters: Runtime PARTIAL; Provider PARTIAL; MCP SPEC_ONLY; Plugin SPEC_ONLY; Storage PARTIAL; UI NOT_STARTED; Browser ADR_REQUIRED.

Doc drift to correct: README describes Agent and Session management as Implemented where the target spec calls them PARTIAL; backlog ADR IDs `ADR-001..009` collide with accepted `docs/architecture/adr` IDs; NACG/School Node are specified capabilities, not implemented deployments.

## 3. Critical path — Provider Independence → H2 Orchestrator → H5 QA/Integration

Dependency order: Core + Workspace + Security + Session Manager → Agent/Monitor/Efficiency → Workflow/Intelligence/Knowledge/Orchestrator → UI/Developer/Git/Extensions → optional Lab/Shader. Providers are owned by Nexus (`docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md`); OmniRoute remains optional/replaceable.

### H1 — Provider Independence

Establish Nexus-owned provider registry, routing, fallback, retry, circuit breaker, health and budget governance behind versioned contracts, with replaceable adapters.

Open inputs: `ADR-002` API transport and streaming protocol; `ADR-004` identity/authentication/secret storage; `ADR-005` policy representation/evaluation; `ADR-007` provider adapter canonical request/response/event schema.

Work:
- Canonical provider/request/response/event schema plus capability detection, compatibility matrix and contract tests
- Nexus-owned fallback, circuit breaker and policy-governed routing
- Budget governance: durable usage/pricing provenance, atomic reservations, reconciliation
- Versioned contract gate covering ahead/removed/major-mismatch for all adapter families

Release gate H1: provider conformance suite against echo/fixture/vendor simulators; fallback and circuit breaker covered by fault-injection tests; `npm run verify` clean; `ADR-002/004/005/007` accepted before binding.

### H2 — Orchestrator

Build the H2 Orchestrator on Agent + Session Manager + Policy + Reliability. The current `AgentRunner` executes one agent task; H2 adds multi-agent DAG, decomposition, scheduling, delegation, conflict control, result aggregation, reassignment and recovery.

Open inputs: workflow graph serialization/expression model (`ADR-012`); durable storage engines and multi-node consistency guarantees; runtime checkpoint/resume guarantees per Runtime Adapter (`ADR-006`).

Work:
- Durable DAG task scheduler with immutable versions, graph validation, retries, compensation
- Session lifecycle bound to orchestration runs; leases, reconnect, event replay, checkpoint mismatch
- Inter-agent messaging, delegation, conflict integration, worker-loss recovery
- Approval waits, idempotency keys, dead-letter handling
- Contract tests for orchestrator DAG semantics

Release gate H2: DAG scheduling, conflict control, result aggregation and reassignment tests traceable to `docs/specifications/ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION.md`; cancellation race and worker-crash recovery covered; NACG review gate for cross-system changes.

### H3–H4 — Adjacent systems in dependency order

- H3: Memory, Knowledge Ingestion, Intelligence (need storage/schema, privacy-policy, embedding/index decisions `ADR-010/011`; feed Intelligence/Orchestrator)
- H4: Policy Engine enforcement at execution time, Sync conflict strategy (`ADR-013`), authenticated versioned API Gateway entry points, governed Automation scheduler

### H5 — QA/Integration (release readiness)

Full integration QA across UI/gateway/orchestration/durable state; NACG post-merge integration checks; release acceptance per `docs/specifications/TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md` §8.

Work:
- End-to-end user journeys across UI, gateway, orchestration, durable state
- Resilience: outage, retry, crash, replay, timeout, corruption, recovery
- Security gates: secret scanning, dependency review, authorization tests
- Accessibility/usability: keyboard, screen reader, reduced motion, responsive
- Reproducible builds, artifact provenance/SBOM, signing, staged promotion, tested rollback
- NACG: independent review, exact-SHA merge gate, post-merge integration QA

Release gate H5: all required checks on exact candidate SHA; independent reviews complete; no unresolved blocking issue; migration and rollback/forward-fix verified; compatibility matrix validated; artifact integrity verified; rollback owner assigned. CI success alone does not authorize release; merge and release are separate decisions.

## 4. Near-term parallel tracks (do not block H2)

| Track | Depends on | Deliverable |
| --- | --- | --- |
| Policy Engine decision contract | `ADR-004/005` | versioned ALLOW/DENY/REQUIRE_APPROVAL evaluator, approvals, audit |
| Reliability primitives | — | bounded classified retry, circuit breakers, bulkheads, dead letters |
| Sync conflict strategy | `ADR-013` | per-entity conflict policy, tombstones, offline queue |
| Extension trust/rollback | `ADR-014` | manifest validation, permission lifecycle, quarantine |
| NACG CI/merge automation | governance decision | independent-review integration, exact-SHA gate |

## 5. Long-term parallel tracks (after H2/H3 mature)

| Track | Depends on | Priority |
| --- | --- | --- |
| Graphical UI / platform | `ADR-009`, authoritative APIs, identity/scope | P0 if graphical UX is a release goal |
| Browser adapters (DOM/Visual/Code/Runtime) | `ADR-018`, Policy Engine, browser backend/isolation | P1 |
| Shader backend/fallback | `ADR-019` | P3 optional UI capability |
| Nexus Lab experiments | Agent, Workflow, Efficiency, evaluation decisions | P3 |
| Developer/Git workspaces | Workspace, Git, Agent, policy | P2 |
| Multi-node sync/deployment | Sync `ADR-013`, identity `ADR-004`, deployment topology | P1 |

## 6. Priorities and release gates

Priorities express prerequisites, not delivery dates. Every behavior change ships with tests; `npm run verify` must pass (`AGENTS.md` rule 11). No new top-level system/package/runtime dependency without accepted ADR and scope change (rule 10).

| Priority | Meaning | Release gate requirement |
| --- | --- | --- |
| P0 | Foundation / authority prerequisite | ADR accepted + contract tests + verify clean + independent review |
| P1 | Feature family | ADR + integration tests + rollback plan + NACG review |
| P2 | Operational refinement | tests + documentation sync |
| P3 | Optional | tests only if implemented; may remain SPEC_ONLY |

Gates: H1 → H2 → H5 sequentially on critical path; parallel tracks gated by their own ADR + verify.

## 7. References to matrices

- **18 core systems:** `docs/specifications/CORE-PRODUCT-SYSTEMS.md`, `docs/specifications/PLATFORM-AND-ENGINEERING-SYSTEMS.md`, `docs/specifications/KNOWLEDGE-ORCHESTRATION-SYSTEMS.md` (`docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md` coverage checklist; `REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` §2).
- **8 cross-cutting capabilities:** `docs/specifications/CROSS-CUTTING-CAPABILITIES.md` (`REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` §3).
- **7 adapter families:** `docs/specifications/ADAPTER-ARCHITECTURE-SPECIFICATION.md` §§2–8 (`REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` §4).
- Traceability: `REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` §5 — requirement ID → spec version → implementation commit → tests → CI evidence → review → acceptance date. Incomplete or stale evidence blocks completion.
- Open decisions: `docs/specifications/ADR-BACKLOG-AND-DECISION-RECORDS.md` (§2–4) — open until explicitly accepted; resolve ID collision with `docs/architecture/adr` before treating backlog IDs as prerequisites.

---
*Baseline references at commit c6f6daf; no acceptance claim is made in this document.*
## 8. Nexus OpenCode Bridge v0.1 — independently deliverable workstream

**Placement:** Scoped implementation workstream inside the existing P01–P07 roadmap, not a new top-level system, cross-cutting capability, or adapter family. The Bridge is planned to use the MCP Adapter boundary (SPEC_ONLY) and Runtime Adapter boundary (PARTIAL), integrating Security, Observability and Automation. The first target is authenticated ChatGPT MCP-to-OpenCode Server communication on a Windows primary PC.

**Initial scope (v0.1):**
- A local Bridge service communicates with the local OpenCode Server API; OpenCode Server is not directly exposed to the public internet.
- ChatGPT can create/list or inspect sessions, submit tasks, read messages/results and observe task/session status through the Bridge.
- A secure HTTPS tunnel provides the external ingress; Bridge authentication, explicit authorization, allowlisted operations and auditable request/result records are mandatory.
- Track asynchronous OpenCode execution through completion and retrieve the final response; an accepted prompt or queued request is not evidence of task completion.
- Destructive filesystem operations and Git merge/push actions remain approval-gated; no implicit authority is granted by connectivity.

**Boundaries and sequencing:** v0.1 is a simple authenticated session/task relay, not a multi-session scheduler. Orchestrator integration is a later consumer of the Bridge contracts. The workstream can proceed independently of P01's provider implementation but must satisfy Security/Policy and API transport prerequisites before external access. Do not mark the MCP Adapter family complete merely because this Bridge uses MCP.

**Acceptance evidence:** versioned MCP/Runtime boundary contracts; authentication and authorization tests (including deny-by-default and expired/revoked credentials); operation allowlist and approval tests; tunnel-to-local-only topology verification; audit/redaction tests; async completion/result retrieval tests; failure, timeout, reconnect and duplicate-request tests; Windows deployment/runbook; exact-head CI and independent review. No OpenCode Server public exposure; no secrets in logs.

**Status:** planned workstream only. No Bridge implementation or deployment is claimed by this roadmap entry.
