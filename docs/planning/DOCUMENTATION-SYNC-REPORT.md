# Project Nexus — Documentation Sync Report

Baseline: commit `c6f6daf`. Sources: `README.md`, `AGENTS.md`, `docs/specifications/`, `docs/architecture/`. Status vocabulary: IMPLEMENTED / PARTIAL / SPEC_ONLY / NOT_STARTED / BLOCKED / ADR_REQUIRED.

## Documentation-implementation synchronization principle

Specifications are targets, not evidence of implementation (`docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md`). Every status claim in a durable document must be backed by repository evidence at the current baseline and must use the status vocabulary above. When implementation and documentation diverge, record the drift, the evidence, and the planned fix; do not mark a fix complete until it is verified. Spec coverage is not implementation completion (`REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` §1, §5). A requirement cannot be marked complete if mandatory evidence is missing or tied to a stale revision.

## Drift ledger

| # | Document | Drift | Evidence at c6f6daf | Status | Disposition |
| --- | --- | --- | --- | --- | --- |
| 1 | `README.md` | Agent runtime and Session management rows marked Implemented; target spec treats both as PARTIAL | Foundation slices exist; full descriptor/IO validation, portable checkpoints, leases, disconnect recovery are missing | PARTIAL | Applied in `README.md`: provider, agent and session rows set to Partial; target-level matrix linked |
| 2 | `AGENTS.md` | Rules reference architecture decisions/tests but do not note the backlog ID collision or current status vocabulary | Backlog uses `ADR-001..009` open; `docs/architecture/adr` uses same IDs as accepted | PARTIAL | Backlog authority clarified in its source; `AGENTS.md` now requires evidence-linked status updates |
| 3 | `docs/specifications/ADR-BACKLOG-AND-DECISION-RECORDS.md` | Backlog IDs collide with accepted `docs/architecture/adr` IDs | Both sets use `ADR-001..009` for different decisions | PARTIAL | Applied identifier warning; accepted ID allocation still requires ADR decision |
| 4 | `docs/specifications/CROSS-CUTTING-CAPABILITIES.md` | Capability status not reconciled with baseline (Observability PARTIAL, Reliability PARTIAL, Sync/API Gateway/Policy ADR_REQUIRED, Release/Spec PARTIAL, Automation SPEC_ONLY) | Repository inspection at c6f6daf | PARTIAL | Added documentation synchronization duties to Specification, Release Engineering and Automation; target-level status lives in the matrix |
| 5 | `docs/specifications/NACG-AND-SCHOOL-NODE-OPERATIONS-SPECIFICATION.md` | Spec describes contribution lifecycle, node roles; no implementation evidence | No contribution coordination, GitHub App, or node deployment in `.github/workflows/ci.yml` | SPEC_ONLY | Added NACG review duty; spec remains target, not deployed governance |
| 6 | Broken/fragile documentation link(s) | Links referencing missing targets or stale paths | Link check at baseline | — | Fixed `docs/wave-05/cost-budget.md:5` to `../architecture/adr/ADR-036-cost-budget-tracking.md` |

Additional baseline observations (not yet assigned):

- Provider runtime permits an empty capability list for older adapters (`packages/core/src/provider-runtime.ts`), so declaration accuracy is incomplete.
- Cancellation outcome may be reported as success when finishReason is `cancelled` (`packages/core/src/agent-runtime.ts`), then recorded as succeeded.
- Event bus dispatch is best-effort with no authoritative recovery stream; durable UI state must read from stores.
- Release Engineering rollback for `0003_session_revisions` retains its column (`packages/infrastructure/src/migrations/0003-session-revisions.ts`), not a destructive rollback.

## Evidence index

| Source | Type |
| --- | --- |
| `docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md` | Spec coverage; states targets are not implementation |
| `docs/specifications/REQUIREMENTS-TRACEABILITY-AND-COVERAGE-MATRIX.md` | Requirement groups 18+8+7; completion evidence template |
| `docs/specifications/TEST-STRATEGY-AND-RELEASE-ACCEPTANCE-SPECIFICATION.md` | Layers, traceability, release gate |
| `docs/specifications/CROSS-CUTTING-CAPABILITIES.md` | 8 cross-cutting capability definitions |
| `docs/specifications/ADR-BACKLOG-AND-DECISION-RECORDS.md` | Open decisions (ID collision) |
| `docs/architecture/PROJECT-NEXUS-SYSTEM-CATALOG.md` | Canonical inventory |
| `docs/architecture/adr/README.md` | Accepted ADRs |
| `README.md` | Implementation status claims |
| `AGENTS.md` | Contribution rules |
| `packages/*/src`, `packages/*/test` | Source and test evidence locations |

## Changes in this documentation PR

The baseline audit identified drift at `c6f6daf`. This branch applies evidence-based documentation-only corrections; verification below is separate from implementation acceptance.

1. `README.md`: label Provider runtime, Agent runtime and Session management as partial target-system slices, retaining descriptions of the working foundation; link to evidence matrices.
2. `AGENTS.md` and `docs/architecture/PROJECT-NEXUS-SYSTEM-CATALOG.md`: make documentation–implementation synchronization a required rule and global principle, not a new system/capability.
3. `docs/specifications/ADR-BACKLOG-AND-DECISION-RECORDS.md`: warn that provisional backlog IDs collide with accepted ADR IDs; no architecture option was silently chosen.
4. `docs/specifications/CROSS-CUTTING-CAPABILITIES.md`: add release, specification and automation synchronization requirements; automation is a target, not a deployed check.
5. `docs/specifications/NACG-AND-SCHOOL-NODE-OPERATIONS-SPECIFICATION.md`: require independent reviewer to verify documentation impact; no implemented reviewer/App implied.
6. `docs/specifications/UI-COMPONENT-AND-INTERACTION-SPECIFICATION.md`: align mutation state list with its existing expired intent state.
7. `docs/specifications/SYSTEM-SPECIFICATIONS-INDEX.md`: link to the new planning evidence.
8. `docs/wave-05/cost-budget.md`: correct relative path to the existing accepted ADR-036.

The ten planning reports under `docs/planning/` describe targets, evidence, dependency order and remaining acceptance work. They do not implement any proposed functionality. After independent review and PR merge, re-audit the exact merge SHA before updating any delivery status.

## Synchronization rule for future work

- Update the owning spec when behavior changes, in the same change set as the code and tests (`AGENTS.md` rule 11; `CROSS-CUTTING-CAPABILITIES.md` §7 Specification).
- Use the status vocabulary; do not upgrade a status without linked code and test evidence.
- Re-check this ledger whenever implementation advances; stale entries are BLOCKED until re-verified.
