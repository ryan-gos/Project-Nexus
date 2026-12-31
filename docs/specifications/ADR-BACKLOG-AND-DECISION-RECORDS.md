# Project Nexus — Architecture Decision Record Backlog

> This backlog identifies choices that must be resolved through ADRs. It deliberately does not preselect technologies without evidence.

> **Identifier warning:** The `ADR-001` etc. labels in this target-spec backlog are provisional local row labels, not accepted ADR numbers. `docs/architecture/adr/README.md` already assigns those IDs to other decisions. Resolve each open question against the accepted register by title and allocate a unique ID only when recording a new decision; do not infer acceptance or overwrite accepted ADRs.

## 1. ADR lifecycle

PROPOSED → INVESTIGATING → ACCEPTED or REJECTED → SUPERSEDED where applicable. Each ADR records context, constraints, options, evaluation criteria, decision, consequences, security impact, migration, rollback, owner, reviewers and date.

Accepted ADRs must preserve the frozen 18+8 architecture and Forward Compatibility. Reversal requires a new ADR; history is not overwritten.

## 2. Priority 0 — required before foundational implementation

| ID | Decision | Required evaluation |
| --- | --- | --- |
| ADR-001 | Persistence backend and transaction model | workload, concurrency, migration, backup/restore, portability |
| ADR-002 | API transport and streaming protocol | browser/client support, reconnect, cancellation, proxy compatibility |
| ADR-003 | Internal event delivery and durability | ordering, replay, outbox/inbox, deployment complexity |
| ADR-004 | Identity, authentication and secret storage | threat model, local/remote deployment, rotation and recovery |
| ADR-005 | Policy representation and evaluation | expressiveness, determinism, caching, audit and revocation |
| ADR-006 | Runtime Adapter initial OpenCode contract mapping | lifecycle, session identity, event model, cancellation and capability gaps |
| ADR-007 | Provider Adapter canonical request/response/event schema | multimodal preservation, tool calls, errors, usage and protocol evolution |
| ADR-008 | Workspace isolation and execution sandbox | OS support, filesystem/network boundaries, resource limits |
| ADR-009 | UI framework and platform baseline | accessibility, responsive design, desktop/mobile, ecosystem longevity |

## 3. Priority 1 — required before corresponding feature families

| ID | Decision | Required evaluation |
| --- | --- | --- |
| ADR-010 | Memory indexing and embedding strategy | multilingual retrieval, cost, privacy, rebuild and model portability |
| ADR-011 | Knowledge extraction/OCR pipeline | format coverage, fidelity, resource bounds and provenance |
| ADR-012 | Workflow definition serialization and expression model | versioning, determinism, safety and bounded iteration |
| ADR-013 | Sync conflict strategy per entity class | offline support, user data loss risk and causal metadata |
| ADR-014 | Extension sandbox and package trust | platform support, permission broker, signing and revocation |
| ADR-015 | Observability backend and retention | cost, cardinality, privacy and offline deployments |
| ADR-016 | Artifact/object storage and content addressing | large files, deduplication, integrity and retention |
| ADR-017 | Search/index backend | query patterns, authorization filters, update lag and rebuild |
| ADR-018 | Browser automation backend and isolation | DOM/visual support, browser profiles, downloads and credential safety |
| ADR-019 | Shader language/backend matrix | supported platforms, compiler maturity, fallback and reproducibility |

## 4. Priority 2 — operational and product refinement

| ID | Decision | Required evaluation |
| --- | --- | --- |
| ADR-020 | Release signing and key custody | reproducible artifacts, key rotation and recovery |
| ADR-021 | Node discovery and secure remote connectivity | authentication, NAT traversal, revocation and exposure |
| ADR-022 | Notification delivery and user preference model | delivery guarantees, privacy and quiet hours |
| ADR-023 | Voice/audio processing boundaries | latency, consent, retention, local/cloud processing |
| ADR-024 | Experiment evaluation harness | reproducibility, datasets, model drift and cost |
| ADR-025 | Localization and language fallback | resource format, runtime switching and RTL support |

## 5. Decision evaluation rules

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

## 6. Required ADR template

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

## 7. Current status

All listed items are OPEN until an explicit accepted ADR is committed. This backlog is not permission to delay safe implementation work that does not depend on the unresolved choice. Use adapters and temporary reversible defaults where appropriate.
