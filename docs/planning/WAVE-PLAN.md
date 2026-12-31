# Wave plan — target delivery roadmap after c6f6daf

These are **future proposed waves**, not the historical delivered `docs/wave-01` through `docs/wave-05` records. Numbering P01–P07 avoids conflating proposal with shipped Wave IDs. No release dates are claimed; ordering is dependency-critical only for the spine, not for parallel branches.

> Every wave specifies: goal, core systems, cross-cutting, adapters, prerequisites, concrete tasks, parallel tasks, agent roles (independent reviewer), complexity/resources, tests, acceptance, deliverables, risks/rollback, doc sync. The spine is Provider Independence → H2 Orchestrator → H5 QA/Integration (P01 → P02 → P03). Independent branches (security/policy, API/UX, memory/knowledge, NACG/School Node/GitHub Apps) run in parallel where gates allow and are NOT prerequisites for H5. Long-tail items are staged; none are all in one wave.

## Proposed Wave P01 — Provider Independence (spine start)

- **Goal:** Nexus-owned provider registry, canonical capability matching, routing policies, equivalent fallback, classified retry, circuit breaker, health probes, and atomic budget reservation; OmniRoute optional/replaceable without losing governance.
- **Core systems:** Core, Workspace, Security, Efficiency (budgeting/pricing ledger), Provider Registry/Runtime.
- **Cross-cutting:** Policy Engine, Observability, Reliability, API Gateway, Specification.
- **Adapters:** Provider Adapter, Storage Adapter.
- **Prerequisites:** Accepted ADR-001…ADR-038 baseline; monorepo contracts-first rules; `OPEN-PROVIDER-SCHEMA` and `OPEN-IDENTITY` open but non-blocking for registry scaffolding.
- **Concrete tasks:**
  1. Characterize at least two real provider protocol families using `docs/planning/PROVIDER-PROTOCOL-VALIDATION-MATRIX.md`; keep raw wire fixtures separate from normalized Provider fixtures. Only then propose canonical schema/capability changes in `@nexus/contracts`.
  2. Nexus-owned Provider Registry with status tracking (HEALTHY, DEGRADED, QUARANTINED, etc.) and timestamped health probes.
  3. Routing decision engine: hard-constraint filtering, cost/latency estimation, atomic budget reservation (`Efficiency`).
  4. Bounded classified retry, exponential backoff with jitter; circuit breaker (CLOSED, OPEN, HALF_OPEN) with health recovery.
  5. OmniRoute as optional/swappable backend adapter; Nexus retains fallback/retry/circuit/budget authority.
- **Parallel tasks:** Security policy evaluation rules and audit logging structure; base telemetry bridge (`ObservabilityBridge`) and structured-logger redaction tests.
- **Agent roles (independent reviewer):** Code-reviewer agent audits provider dispatch isolation and atomic reservation logic; zero write access to code files.
- **Complexity/resources:** Medium; bounded local CPU/memory; zero external paid deps; 1 developer + 1 test engineer.
- **Tests:** `provider-conformance.test.ts`, `routing-policy.test.ts`, `circuit-breaker.test.ts`, `cost-budget.test.ts` with recorded fixtures.
- **Acceptance:** Passing capability mismatch tests; provider outage fallback; rate-limit retry with jitter; circuit breaker recovery; atomic budget exhaustion blocks dispatch.
- **Deliverables:** Verified provider registry, routing engine, retry/circuit mechanisms, budget reservation ledger, passing test bundle.
- **Risks/rollback:** Risk of infinite retry loops or billing overruns; rollback via feature flag or reverting to echo/fixture provider adapter.
- **Doc sync:** Update `docs/architecture/adr/` with accepted routing ADRs; sync implementation evidence in `docs/specifications/REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md`.

## Proposed Wave P02 — H2 Orchestrator (multi-session durable task DAG)

- **Goal:** Durable multi-session task DAG execution, deterministic decomposition, leasing, write isolation, inter-agent messaging, failure recovery.
- **Core systems:** Agent, Orchestrator, Session Manager, Workspace, Security, Monitor.
- **Cross-cutting:** Reliability, Sync, Observability, Policy Engine, Automation.
- **Adapters:** Runtime Adapter, Storage Adapter (SQLite session/task store).
- **Prerequisites:** Wave P01 Provider Independence; accepted ADR-018 / ADR-021 / ADR-023 SQLite concurrency hardening; `OPEN-RUNTIME-MAP` open but non-blocking for DAG scaffolding.
- **Concrete tasks:**
  1. Durable task DAG data model, cycle detection, strict validation in `Orchestrator`.
  2. Session Manager lifecycle state machine (NEW, STARTING, ACTIVE, WAITING, RECOVERING, TERMINATED, FAILED) with persistent checkpointing.
  3. Task assignment, lease acquisition, write-set overlap detection to serialize conflicting workspace edits.
  4. Inter-agent messaging bus: typed artifacts, status updates, sanitized delegation queries.
  5. Worker crash recovery, task reassignment with prior artifact preservation, cancellation propagation.
- **Parallel tasks:** Session-store connection serialization and read-snapshot testing (`ADR-038`); observability metrics for queue depth, dispatch delay, worker saturation.
- **Agent roles (independent reviewer):** Security-reviewer agent inspects context sanitization and write-scope isolation boundaries; separate Agent Session from Developer.
- **Complexity/resources:** High; local SQLite persistence; 2 developers + 1 test engineer.
- **Tests:** `orchestrator-dag.test.ts`, `session-store.test.ts`, `session-concurrency.test.ts`, `agent-run-orchestration.test.ts`.
- **Acceptance:** Passing DAG cycle rejection, duplicate dispatch prevention, worker crash recovery with preserved worktree state, write-conflict serialization.
- **Deliverables:** Fully functional Orchestrator, Session Manager, durable store wiring, test suite.
- **Risks/rollback:** Risk of deadlock or orphaned task leases; rollback via state-machine reset script and reverting to single-agent runner.
- **Doc sync:** Update Orchestrator and Session Manager requirement status in traceability matrix; record task-graph schema ADR.

## Proposed Wave P03 — H5 QA/Integration (spine capstone)

- **Goal:** H5 QA/Integration gating (test → independent review → integrate → fix → re-review → exact-head merge gate → post-merge QA), end-to-end resilience, release acceptance.
- **Core systems:** Developer, Git, Security, Monitor, Core, Orchestrator.
- **Cross-cutting:** Release Engineering, Automation, Policy Engine, Specification, Reliability.
- **Adapters:** Storage Adapter, Git/PR Adapters.
- **Prerequisites:** Waves P01–P02 completed and verified; exact-head CI and branch-protection configuration.
- **Concrete tasks:**
  1. Exact-head CI merge gate enforcing required test success, zero blocking security issues, strict independent review approvals.
  2. NACG contribution state machine skeleton with human-required overrides for core/security changes (full governance in P05).
  3. End-to-end integration and resilience test suites across the platform matrix (Windows/Linux/macOS toolchains).
  4. Disaster recovery restore drill; backup/restore runbook verification.
  5. Final release acceptance review; release notes and artifact provenance/integrity verification.
- **Parallel tasks:** Documentation audit and cross-system trace verification; post-release monitoring setup.
- **Agent roles (independent reviewer):** Dedicated security reviewer and test engineer run adversarial branch tests and independent PR audits.
- **Complexity/resources:** High; governance and multi-node coordination; full team (all roles).
- **Tests:** `merge-gate.test.ts`, `end-to-end-journey.test.ts`, `disaster-recovery.test.ts`.
- **Acceptance:** Passing exact-head merge gate verification, independent review enforcement, disaster recovery restore drill, release gate verification.
- **Deliverables:** H5 integration QA suite, release candidate evidence bundle, verified runbooks.
- **Risks/rollback:** Risk of merge gate deadlock; rollback via manual human merge override and documented recovery path.
- **Doc sync:** Update all 18 systems and 8 cross-cutting capabilities to reflect verified implementation evidence; archive Wave planning records.

## Proposed Wave P04 — Security/Policy + API/UX independent branches (parallel)

- **Goal:** Establish security/policy authority and API/UX contract baseline; independent branches that can start without waiting on the spine.
- **Core systems:** Core, Workspace, Security, UI (contract boundary only), API Gateway.
- **Cross-cutting:** Policy Engine, Reliability, Observability, Sync, Automation.
- **Adapters:** API Gateway, UI Adapter, Storage Adapter.
- **Prerequisites:** `OPEN-IDENTITY`, `OPEN-POLICY`, `OPEN-API-TRANSPORT`, `OPEN-SANDBOX`, `OPEN-UI-FRAMEWORK` open; spine P01–P03 not required for branch startup.
- **Concrete tasks:**
  1. Security: identity/authN/secret storage design; default-deny policy contract; scoped approval/revocation/audit; execution-time recheck.
  2. Policy Engine: versioned, testable, explainable rules; ALLOW/DENY/REQUIRE_APPROVAL with obligations and expiry.
  3. API/UX: transport/schema decisions (HTTP/SSE/WebSocket per use case); authenticated API Gateway with versioned envelopes; event cursor/replay; authoritative state projection.
  4. UI Adapter contract: accessible shell, task/provider views, offline/loading/error states; keyboard/screen-reader conformance.
- **Parallel tasks:** Threat model and incident runbooks; UI wireframes/keyboard journeys against mocks; policy representation evaluation (two+ options).
- **Agent roles (independent reviewer):** Security-reviewer agent inspects default-deny boundaries and secret-handling; no write access to code files.
- **Complexity/resources:** Medium-High; security design + UI contract; 2 developers + 1 security reviewer.
- **Tests:** `policy-engine.test.ts`, `identity-secret.test.ts`, `api-gateway.test.ts`, `ui-reconciliation.test.ts`, `stream-framing.test.ts`.
- **Acceptance:** Passing default-deny, scope isolation, revocation, audit, auth/scope enforcement, fragmented-stream recovery, optimistic-update rollback, accessibility keyboard/screen-reader journeys.
- **Deliverables:** Security/policy contract baseline, API Gateway scaffolding, UI Adapter contract, test suites.
- **Risks/rollback:** Risk of time-of-check/time-of-use bypass or token leakage; rollback via policy default-deny enforcement and API version deprecation.
- **Doc sync:** Record `OPEN-IDENTITY`, `OPEN-POLICY`, `OPEN-API-TRANSPORT`, `OPEN-SANDBOX`, `OPEN-UI-FRAMEWORK` in ADR register; update traceability matrix for Security and API Gateway.

## Proposed Wave P05 — Memory/Knowledge independent branch

- **Goal:** Canonical memory record lifecycle, multi-source ingestion pipeline, secure retrieval; explicitly independent from H5 QA/Integration (P03), not a prerequisite.
- **Core systems:** Memory, Knowledge Ingestion, Intelligence, Workspace, Security.
- **Cross-cutting:** Policy Engine, API Gateway, Observability, Sync.
- **Adapters:** Storage Adapter, Provider Adapter.
- **Prerequisites:** Secure workspace confinement; `OPEN-MEMORY-INDEX`, `OPEN-KNOWLEDGE-PIPELINE`, `OPEN-SYNC-CONFLICT` open but non-blocking for pipeline scaffolding.
- **Concrete tasks:**
  1. Context assembler with token budgeting, mandatory safety constraint preservation, source trust labeling.
  2. Canonical memory write pipeline (Archive, Structured, Graph, Retrieval Index) with conflict preservation and temporal validity.
  3. Knowledge ingestion connectors (PDF, Markdown, code repos) with preflight validation, chunking, incremental extraction.
  4. Secure retrieval pipeline: permission filtering, recency/confidence ranking, provenance attachment.
  5. User control workflows: inspect, correct, suppress, export, deletion propagation (tombstones).
- **Parallel tasks:** UI/UX alignment for Memory Center and knowledge status indicators; vector/lexical index evaluation.
- **Agent roles (independent reviewer):** Test-engineer agent constructs malformed-file and prompt-injection test suites; independent reviewer separate from Developer session.
- **Complexity/resources:** High; heavy text extraction and indexing; 2 developers + 1 ML/data engineer.
- **Tests:** `memory-retrieval.test.ts`, `knowledge-ingestion.test.ts`, `context-assembly.test.ts`, `deletion-propagation.test.ts`.
- **Acceptance:** Passing source-provenance preservation, contradiction handling, scope-isolated retrieval, deletion tombstone verification, prompt-injection neutralization.
- **Deliverables:** Context assembler, memory ledger, ingestion pipeline, retrieval router, test suite.
- **Risks/rollback:** Risk of index drift or memory leaks; rollback via index rebuild and tombstone replay.
- **Doc sync:** Sync specification status for Memory and Knowledge Ingestion; publish retrieval/sync ADRs; update Requirements Traceability Matrix.

## Proposed Wave P06 — NACG / School Node / GitHub Apps branch

- **Goal:** NACG contribution governance, School Node remote maintenance profile, GitHub Apps integration; exact-head CI/branch protection.
- **Core systems:** Developer, Git, Security, Monitor, Core, Orchestrator.
- **Cross-cutting:** Release Engineering, Automation, Policy Engine, Specification, Reliability.
- **Adapters:** Storage Adapter, Git/PR Adapters.
- **Prerequisites:** Waves P01–P03 completed and verified; `OPEN-NODE-CONNECTIVITY` open but non-blocking for NACG scaffolding; School Node only after node trust/connectivity gates.
- **Concrete tasks:**
  1. Exact-head CI merge gate enforcement (reinforcing P03 gate) for governance changes.
  2. NACG contribution state machine (OPEN → TRIAGING → ACCEPTED → DEVELOPMENT → PR_OPEN → CI_RUNNING → REVIEWING → APPROVED → MERGE_GATE → MERGED → INTEGRATION_QA → COMPLETED) with HUMAN_REQUIRED overrides for core/security changes.
  3. School Node low-resource remote maintenance profile: bounded concurrency (max 2 worker sessions), isolated reviewer credentials, secure authenticated connectivity.
  4. GitHub Apps minimal permissions; webhook signature verification; delivery-ID deduplication.
  5. Post-merge integration QA and linked issue/Wave status updates.
- **Parallel tasks:** Documentation audit; post-release monitoring setup.
- **Agent roles (independent reviewer):** Dedicated security reviewer and test engineer run adversarial branch tests and independent PR audits; Reviewer receives read-only source access only.
- **Complexity/resources:** High; governance and multi-node coordination; full team (all roles).
- **Tests:** `nacg-workflow.test.ts`, `merge-gate.test.ts`, `school-node-isolation.test.ts`, `end-to-end-journey.test.ts`, `disaster-recovery.test.ts`.
- **Acceptance:** Passing exact-head merge gate verification, independent review enforcement, School Node resource quota compliance, disaster recovery restore drill.
- **Deliverables:** Operational NACG automation, School Node profile, full test evidence bundle, release candidate.
- **Risks/rollback:** Risk of merge gate deadlock or remote node credential compromise; rollback via manual human merge override, immediate token revocation, security hold.
- **Doc sync:** Update traceability and governance records; archive Wave planning records.

## Proposed Wave P07 — Long-tail staged (not all in one wave)

- **Goal:** Stage long-tail capabilities one at a time with blockers identified and incremental value delivered; never gate core correctness on optional items.
- **Core systems:** varies by sub-capability (Nexus Lab, Extensions, Shader, Intelligence, UI, Agent, Orchestrator, Session Manager).
- **Cross-cutting:** Policy Engine, Observability, Reliability, Security, Release Engineering.
- **Adapters:** varies by sub-capability (Browser, Extension, Shader, Storage).
- **Prerequisites:** Waves P01–P06; each sub-capability has its own open decision key (`OPEN-LAB-EVAL`, `OPEN-EXTENSION-SANDBOX`, `OPEN-SHADER-MATRIX`, `OPEN-VOICE`, `OPEN-BROWSER-BACKEND`).
- **Concrete tasks:**
  1. **Nexus Lab:** isolated experiment snapshots, datasets, evaluation, budgets, promotion gates; blocker: `OPEN-LAB-EVAL` (reproducibility harness).
  2. **Extensions:** manifest validation, permission lifecycle, isolation, rollback, quarantine; blocker: `OPEN-EXTENSION-SANDBOX` (sandbox technology per platform).
  3. **Shader:** optional GPU rendering with CPU/non-shader fallback for every essential feature; blocker: `OPEN-SHADER-MATRIX` (backend/language matrix, fallback guarantees).
  4. **Personal agent platform:** scoped identity, memory, agent UX; blocker: `OPEN-IDENTITY` and `OPEN-UI-FRAMEWORK`.
  5. **Proactive/computer use/voice:** governed automation triggers, browser isolation/approval, consent/retention; blocker: `OPEN-VOICE` and `OPEN-BROWSER-BACKEND`.
- **Parallel tasks:** None within long-tail; each sub-capability is sequential to avoid overload. Documentation and traceability can proceed alongside.
- **Agent roles (independent reviewer):** Code-reviewer agent per sub-capability; security reviewer for extension/sandbox and voice/consent boundaries.
- **Complexity/resources:** High per sub-capability but staged; 1-2 developers per sub-capability; optional GPU for shader.
- **Tests:** per sub-capability acceptance suites (`nexus-lab.test.ts`, `extension-lifecycle.test.ts`, `shader-fallback.test.ts`, etc.).
- **Acceptance:** per sub-capability: budget exhaustion/stop conditions, sandbox escape isolation, fallback correctness with no-GPU startup, consent/retention, staged value delivery.
- **Deliverables:** One staged long-tail capability at a time, each with its own test bundle and doc sync.
- **Risks/rollback:** Risk of overloading a single wave; rollback per sub-capability via feature flag and quarantine/disable. Shader must never gate core correctness.
- **Doc sync:** Update traceability matrix per sub-capability; record open decision keys as ADRs when resolved.
## Cross-wave workstream — Nexus OpenCode Bridge v0.1

This is an independently deliverable implementation workstream within the existing P01–P07 plan, not P08 and not a new system or adapter family.

- **Placement:** P04 Security/Policy/API/UX independent branch, using the planned MCP Adapter boundary (SPEC_ONLY) and Runtime Adapter boundary (PARTIAL). Integrates Security, Observability and Automation; P02 Orchestrator may consume the stable Bridge v0.1 contract later.
- **Initial deployment:** Windows primary PC, Bridge co-located with OpenCode Server. Bridge calls the local OpenCode Server API. ChatGPT ingress uses a secure HTTPS tunnel; never expose OpenCode Server directly to the public internet.
- **Scope:** authenticated session create/list/inspect; task submission; message/result retrieval; session/task status tracking; asynchronous completion tracking. v0.1 is a simple relay, not multi-session orchestration.
- **Security gates:** independent Bridge authentication; deny-by-default operation allowlist; scoped authorization; audit logging with secret redaction; explicit approval for destructive filesystem operations and Git merge/push; credential revocation/expiry handling.
- **Tests:** MCP/Runtime contract and compatibility tests; auth/deny/revocation; operation allowlist and approval; local-only upstream reachability; tunnel boundary; audit/redaction; async completion and final-result retrieval; timeout/reconnect/duplicate request handling.
- **Acceptance:** no public OpenCode Server exposure; only authorized Bridge operations succeed; queued prompt is never reported as completed; final OpenCode response and terminal status are retrievable; Windows runbook and exact-head CI evidence exist; independent review passes.
- **Dependencies:** Bridge-specific MCP transport/auth contract (planned; MCP family SPEC_ONLY), Runtime Adapter interface contract (family PARTIAL), Security/Policy decision and audit boundary, and API transport/tunnel decision. P01 Provider Independence is not a prerequisite. P02 Orchestrator integration is deferred until the Bridge v0.1 contract is stable.
- **Doc sync:** update this workstream, dependency map, implementation roadmap and adapter matrix together; report implementation status only against merged code and CI evidence.
