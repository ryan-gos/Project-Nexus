# Architecture Decision Records

**Status:** Active
**Owner:** Architect

ADRs record accepted architecture decisions for Project Nexus. The Wave 01 baseline decisions in
`docs/architecture/overview.md` (D1–D9) are captured here as individual records.

| ADR | Title | Overview IDs | Status |
| --- | --- | --- | --- |
| ADR-001 | Contracts-first monorepo and one-way dependency direction | D3 | Accepted |
| ADR-002 | Zero runtime dependencies, Node.js >= 24, ESM, erasable TypeScript | D1, D2 | Accepted |
| ADR-003 | SQLite through `node:sqlite` behind the `Database` abstraction | D8 | Accepted |
| ADR-004 | Versioned contracts and forward compatibility | D4 | Accepted |
| ADR-005 | Unified `NexusError` error model | D6 | Accepted |
| ADR-006 | Adapter abstractions for providers, agents and sessions | D7 | Accepted |
| ADR-007 | Explicit kernel and module lifecycle | D5 | Accepted |
| ADR-008 | Versioned configuration snapshot and precedence | D9 | Accepted |
| ADR-009 | Provider runtime contract baseline | — (Wave 01.1) | Accepted |
| ADR-010 | Agent runtime contract baseline | — (Wave 01.1) | Accepted |
| ADR-011 | Session manager contract baseline | — (Wave 01.1) | Accepted |
| ADR-012 | Domain contract version registry and gate | — (Wave 02-A) | Accepted |
| ADR-013 | Provider runtime contract foundation | — (Wave 02-A) | Accepted |
| ADR-014 | Agent runtime contract foundation | — (Wave 02-A) | Accepted |
| ADR-015 | Session runtime contract foundation | — (Wave 02-A) | Accepted |
| ADR-016 | Provider runtime service (model catalog, adapter lifecycle, dispatch) | — (Wave 02-B) | Accepted |
| ADR-017 | Agent runtime service, tool permissions and provider port | — (Wave 02-B) | Accepted |
| ADR-018 | SQLite session store (0002_sessions, checkpoints, resume) | — (Wave 02-C) | Accepted |
| ADR-019 | Kernel-owned ProviderRuntime composition | — (Wave 02-C) | Accepted |
| ADR-020 | Runtime hardening: registry validation, adapter ownership, metadata propagation, error categories | — (Wave 02-C) | Accepted |
| ADR-021 | Session store kernel wiring (nexus.core.sessions) | — (Wave 02-D) | Accepted |
| ADR-022 | Runtime domain events and AgentSessionBridge | — (Wave 02-D) | Accepted |
| ADR-023 | SQLite concurrency hardening (busy timeout, retries, read snapshot) | — (Wave 02-D) | Accepted |
| ADR-024 | Provider model routing and reference echo adapter | — (Wave 02-E) | Accepted |
| ADR-025 | CLI session commands and doctor session check | — (Wave 02-E) | Accepted |
| ADR-026 | Agent run orchestration (AgentRunner) | — (Wave 02-E) | Accepted |
| ADR-027 | Product run command and session create/delete | — (Wave 03) | Accepted |
| ADR-028 | Stream framing (ordered, cancellable, backpressure-aware) | — (Wave 03) | Accepted |
| ADR-029 | Observability bridge (events to logs, metrics and diagnostics) | — (Wave 03) | Accepted |
| ADR-030 | SSE transport encoding for StreamFrame | — (Wave 04) | Accepted |
| ADR-031 | Provider adapter conformance kit and recorded fixtures | — (Wave 04) | Accepted |
| ADR-032 | Optimistic session revision (0003_session_revisions) | — (Wave 04) | Accepted |
| ADR-033 | Vendor OpenAI-compatible provider adapter | — (Wave 05 H1) | Accepted |
| ADR-035 | Session↔agent bridge with tool policy filtering | — (Wave 05 H3) | Accepted |
| ADR-036 | Cost & Budget Tracking (token usage estimation and budget checks) | — (Wave 05) | Accepted |
| ADR-037 | OmniRoute skill adapter and Nexus tool registry | — (Wave 05) | Accepted |
| ADR-038 | Serialize operations on one SQLite connection | — (Wave 05) | Accepted |

Rules:

- Every ADR has Status / Date / Context / Decision / Consequences.
- ADRs are immutable once accepted; change a decision with a new ADR that supersedes the old one
  (set the old record's Status to `Superseded by ADR-NNN`).
- A decision that changes package boundaries, dependencies, contracts or the lifecycle requires an
  ADR in the same change (AGENTS.md hard rule 10).
