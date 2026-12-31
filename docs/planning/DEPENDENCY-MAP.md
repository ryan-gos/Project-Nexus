# Dependency map — target state after c6f6daf

**Reading rule:** Arrows mean a *release gate*, not that every exploratory task must wait. Independent branches can run in parallel with disjoint owners/worktrees. Status is evidence at `c6f6daf`, not specification completeness. Existing CLI/provider/session slices are partial; H2 multi-session orchestration and H5 governance are not delivered. See [WAVE-PLAN](WAVE-PLAN.md) for gates and [ADR-REGISTER](ADR-REGISTER.md) for decisions.

```text
Existing: Core + Workspace + Agent/Session slices + Provider Registry/Runtime,
          provider conformance, stream framing/SSE helpers, Monitor/Efficiency slices
             |
             +--> Provider Independence (Nexus-owned registry, capability routing,
             |    fallback, classified retry, circuit, health/recovery, atomic budget)
             |          |
             |          +--> H2 Orchestrator (durable multi-session task DAG,
             |          |    assignment/leases, write isolation, reviewer separation,
             |          |    recovery) --> H5 QA/Integration (test -> independent
             |          |    review -> integrate -> fix -> re-review -> exact-head
             |          |    merge gate -> post-merge QA)
             |          |
             |          +--> Intelligence/context and later multimodal/voice
             |
             +--> Security/identity/secrets -> Policy Engine/approval/audit
             |       |             (execution-time authority for every branch)
             |       +--> API Gateway auth and external mutation gates
             |       +--> extension/MCP/browser trust and node identity
             |
             +--> durable events + owned state + authoritative replay/reconcile
             |       +--> API/UX branch: API transport/contract -> UI adapter ->
             |       |    accessible shell, task/provider views, offline UX
             |       +--> Workflow + automation (durable scheduling/approval)
             |       +--> Memory/Knowledge branch: scoped records -> ingestion ->
             |       |    verified indexes -> retrieval/deletion -> Intelligence
             |       +--> Sync branch: entity conflict decision -> offline/rejoin
             |
             +--> Developer/Git contracts -> NACG/GitHub Apps branch
                     + policy + H2 + H5 + exact-head CI/branch protection
                     -> School Node profile only after node trust/connectivity,
                        resource and isolation gates
```

| Branch (can start independently) | Must pass before exposure or downstream completion | Parallel work and boundary |
| --- | --- | --- |
| Provider Independence | Provider canonical schema/mapping decision; versioned capability/health observations; route policy, equivalent fallback, retry/circuit and budget conformance; optional OmniRoute removable without losing governance | Provider adapter fixtures, health/usage instrumentation and price provenance can proceed alongside security design; never delegate Nexus routing authority to an aggregator. |
| Security / policy | Identity/secret and policy representation decisions; default deny, scoped approval, revocation, audit and execution-time recheck tests before externally consequential actions | Threat model, policy contract and incident runbooks can advance in parallel with provider and UX contract design. |
| API / UX | Transport/schema decisions; authenticated API, event cursor/replay and authoritative state; accessible UI intent/reconciliation tests before calling a graphical journey complete | UI wireframes/keyboard journeys can run against mocks while gateway and events are built; CLI is not graphical UI. |
| Memory / knowledge | Scope, consent/deletion, indexing/extraction choices; source provenance, retrieval-time permission and stale-index tests | Record schema, ingestion fixtures and retrieval evaluation may be separate bounded tasks; sessions are not memory. |
| NACG / School Node / GitHub Apps | Git/PR authority + policy + H2/H5; exact-head checks and independent reviewer; node identity/connectivity and constrained capacity before any maintenance-node deployment | Git contract and review workflow design can run in parallel with H2; neither a named reviewer nor a GitHub App deployment is evidenced in this repo. School Node is a profile, not a new product system or default development host. |
| Long tail: Lab, personal agent platform, proactive/computer use/voice, extensions, shader | Lab: isolated artifact/evaluation/budget/promotion; personal agents: scoped identity/memory/agent UX; proactive: governed automation; computer use: browser isolation/approval; voice: consent/retention; extensions: trust/sandbox; shader: backend/fallback decision | Stage after useful safe primitives; none is prerequisite for provider independence or H2/H5. Shader must never gate core correctness. |

**Cross-cutting gates for every slice:** versioned contracts and adapter conformance; authorization at execution; bounded cancellation/retry; observed health and unknown outcomes; tests tied to exact revision; independent review; docs/status synced to evidence. No scope change to the 18 core systems + 8 cross-cutting capabilities; Unified Command stays cross-cutting. Remote/deployment work needs explicit authorization, not inferred from this roadmap.

**Sources:** `docs/specifications/{SYSTEM-SPECIFICATIONS-INDEX,CORE-PRODUCT-SYSTEMS,KNOWLEDGE-ORCHESTRATION-SYSTEMS,CROSS-CUTTING-CAPABILITIES,PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION,ORCHESTRATOR-AND-SESSION-MANAGER-SPECIFICATION,NACG-AND-SCHOOL-NODE-OPERATIONS-SPECIFICATION,TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION}.md`; `docs/architecture/adr/README.md`.
## Nexus OpenCode Bridge v0.1 — bounded integration path

The Bridge is an implementation workstream within P01–P07, not a new system or adapter family.

```text
ChatGPT MCP client
       |
 secure HTTPS tunnel
       |
Nexus OpenCode Bridge (auth + allowlist + audit + approval gates)
       |
 local-only OpenCode Server API
       |
 OpenCode sessions / task execution
       |
 async status + final messages/results back through Bridge

Planned MCP Adapter boundary (SPEC_ONLY) + Runtime Adapter boundary (PARTIAL)
Security / Policy + Observability + Automation
       |
       +---- later consumer: P02 Orchestrator (after v0.1 contract stabilizes)
```

| Gate | Required before |
| --- | --- |
| Bridge-specific MCP transport/auth contract (planned; MCP Adapter SPEC_ONLY) and OpenCode Server integration contract built on the existing Runtime Adapter foundation (PARTIAL) | Bridge implementation |
| Bridge identity, deny-by-default authorization, operation allowlist, revocation and audit | Any external ingress |
| HTTPS tunnel boundary and local-only OpenCode Server binding | Remote ChatGPT access |
| Async completion tracking and final-result retrieval | Claiming a task completed |
| Explicit approval for destructive filesystem and Git merge/push operations | Those consequential operations |
| Stable v0.1 contract and integration tests | Later P02 Orchestrator consumption |

P01 Provider Independence is not a Bridge prerequisite. The Bridge must not expose OpenCode Server directly, must not treat queued prompts as completed work, and must not claim the entire MCP Adapter family is implemented. v0.1 is a simple session/task relay; multi-session scheduling remains the responsibility of the later Orchestrator.
