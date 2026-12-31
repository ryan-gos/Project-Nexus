# Project Nexus — Knowledge, Experimentation and Orchestration Specifications

> Status: Detailed target specification
> Scope: Knowledge Ingestion, Nexus Lab, Orchestrator and Session Manager
> These specifications do not create new top-level systems.

## 1. Knowledge Ingestion

**Mission:** Convert authorized heterogeneous sources into structured, searchable knowledge while preserving source identity, hierarchy, provenance, permissions and deletion semantics.

**Connectors:** PDF, DOCX, PPTX, Markdown, TXT, source-code repositories, web pages and future formats. Each connector declares source type, supported versions/features, extraction fidelity, limitations, metadata mapping and failure modes. Connectors are replaceable through versioned contracts.

**Pipeline:** intake/authorization/source version → safety preflight → extraction → normalization → segmentation → enrichment → indexing → verification → publication → incremental update/deletion propagation.

Preflight validates file signature/type, size, archive expansion and parser isolation. Extraction preserves text, tables, headings, lists, links, code blocks, images and embedded metadata to supported fidelity. Unsupported elements and extraction loss are reported. External links are not fetched unless separately authorized.

**Canonical model:** documentId, source identity/version/hash, title, MIME/type, language, timestamps, access scope, trust class, parser identity/version, extraction status and metadata. Ordered blocks carry stable blockId, blockType, parentId, order, content/reference, source location, formatting metadata and extraction confidence. Chunks reference source document and block ranges; they never replace the source.

**Incremental behavior:** content hash and connector version determine reprocessing. Reprocessing is idempotent. Failed new ingestion cannot destroy last known-good published version. Deletion tombstones all derived chunks, embeddings, graph references and caches; stale indexes cannot resurrect content.

**Security:** documents and embedded instructions are untrusted. Parsers run with resource limits and no unnecessary network access. Access controls apply at ingestion and retrieval.

**Acceptance:** fixtures for each format, malformed/oversized files, nested archives, tables/headings/code/images, unsupported content, incremental updates, duplicate ingestion, access revocation and deletion propagation.

## 2. Nexus Lab

**Mission:** Controlled experimentation and comparison of models, prompts, agents, workflows, adapters and configurations.

**Experiment definition:** experimentId, owner, hypothesis, objective, immutable configuration snapshot, tested artifact versions, dataset/evaluation references, parameter matrix, budget ceiling, safety profile, environment and success metrics. Credentials are secure references and excluded from snapshots.

**Lifecycle:** DRAFT → VALIDATING → APPROVED/REJECTED → QUEUED → RUNNING → ANALYZING → COMPLETED, with FAILED, CANCELLED and QUARANTINED outcomes. Risky/costly experiments require approval. Efficiency and Security enforce resource/budget limits.

**Evaluation:** repeatable test cases, baselines, candidate variants, deterministic settings where possible, qualitative rubrics and quantitative metrics. Results include raw observations, aggregate statistics, variance/confidence where meaningful, failures, environment and provenance. Do not rank incomparable datasets or evaluation versions.

**Promotion:** results are not automatically production-ready. Promotion requires acceptance criteria, compatibility, security review where relevant, regression evidence and explicit release/change process. Failed experiments cannot mutate production configuration.

**Acceptance:** immutable snapshots, budget enforcement, cancellation, dataset versioning, reproducibility metadata, incomparable-result warnings, quarantine and promotion gates.

## 3. Orchestrator

**Mission:** Coordinate multi-agent and multi-session work as a durable task graph. Orchestrator plans/co-ordinates; Session Manager owns session lifecycle; Runtime Adapter handles runtime-specific execution.

**Task decomposition:** normalize work into DAG or explicitly declared control-flow graph. Each task has taskId, parentId, objective, scope, dependencies, required capabilities, risk, acceptance criteria, inputs/output schema, resource budget, timeout, retry policy and ownership state. Preserve user intent/constraints. Unsafe-to-parallelize tasks remain sequential.

**Scheduling:** dependency readiness, capability match, agent availability, session capacity, priority, deadlines, budget, risk and workspace conflicts. Record explainable decisions. Apply global/per-resource/workspace/provider concurrency limits. Support starvation prevention/priority aging where needed.

**Delegation:** durable dispatch record links task, agent descriptor/version, session, runtime, workspace/worktree and contract versions. Inter-agent messages use typed envelopes with correlation/causation IDs, sender/recipient, task scope, schema and trust labels. Shared mutable state is prohibited unless guarded.

**Results/integration:** result includes status, artifacts, changed paths, commit/revision, tests, warnings, unresolved questions and provenance. Validate schema and acceptance criteria. Conflicting changes go to integration task, never silently overwrite. Independent review uses a distinct role/session from Developer.

**Recovery:** persist graph/dispatch state. On worker loss, classify resumable/retryable/reassignable. Reassignment accounts for side effects and worktree state. Retries bounded and idempotent/reconciled. Cancellation propagates according to declared policy.

**NACG:** coordinate issue triage, bug development, independent review, CI, revision cycles and integration QA. Branch protection remains authoritative. External issue/PR content is untrusted. Security-sensitive/core changes or uncertain merge decisions enter HUMAN_REQUIRED.

**Acceptance:** DAG validation/cycles, scheduling, resource limits, capability mismatch, cancellation, worker loss, reassignment, conflicting artifacts, duplicate dispatch, independent review and durable recovery.

## 4. Session Manager

**Mission:** Own lifecycle and durable identity of execution sessions across Runtime Adapters. It does not own overall task planning.

**Session record:** sessionId, user/owner scope, workspace/project, runtime adapter/identity, runtime session reference, state, timestamps, active task, parent/correlation IDs, checkpoint reference, capability snapshot, resource reservations, policy context and termination reason. Never store secrets directly.

**Lifecycle:** NEW → VALIDATING → PROVISIONING → ACTIVE, with IDLE, BUSY, WAITING, PAUSED, RECOVERING and terminal COMPLETED, FAILED, CANCELLED, EXPIRED. Runtime-specific states map to stable public states. Validate and audit every transition.

**Operations:** create, attach, inspect, send input, receive events, checkpoint, pause/resume where supported, cancel, terminate, recover, archive and expire. Operations are idempotent where possible. Session identity remains stable if runtime reference changes during recovery.

**Persistence/recovery:** persist enough metadata to reconnect or determine non-recoverability. Checkpoints declare adapter, runtime version, schema version, creation revision and compatibility. Recovery verifies authorization, workspace, policy, runtime capabilities and checkpoint compatibility. Incompatible sessions fail with actionable recovery result rather than silently starting elsewhere.

**Concurrency/isolation:** explicit ownership/lease model. Concurrent control operations serialize or use optimistic version checks. Sessions are isolated by user/workspace/task scope and cannot silently switch workspace/privilege context.

**Acceptance:** duplicate create, stale updates, lease expiry, runtime disconnect, checkpoint mismatch, cancellation race, recovery, ownership isolation and terminal-state immutability.
