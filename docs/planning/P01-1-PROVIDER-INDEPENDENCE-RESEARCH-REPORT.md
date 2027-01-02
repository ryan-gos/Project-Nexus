# P01-1 — Provider Independence Research Report

Date: 2027-01-02
Baseline: `origin/main` at `4cf8dda1af955a6c0405e0454f396f1d3c06ea5f` (P01-0 merged, PR #38)
Scope: read-only research only. No code, tests, ADR acceptance, schema bump, or H2/H5 work was started.

## 1. Evidence index

Primary evidence sources:
- `docs/planning/H1-PROVIDER-INDEPENDENCE-GAP-AUDIT.md` (P01/H1 gap audit, baseline `f107e45`)
- `docs/planning/IMPLEMENTATION-ROADMAP.md` §3 (P01 critical path)
- `docs/planning/WAVE-PLAN.md` (P01/P02/P03 proposed waves)
- `docs/planning/ADR-REGISTER.md` (open ADR inputs)
- `docs/planning/OPEN-PROVIDER-SCHEMA-EVALUATION.md` (provider protocol evidence levels A/B/C/D)
- `docs/planning/PROVIDER-PROTOCOL-VALIDATION-MATRIX.md`
- `packages/contracts/src/provider.ts`
- `packages/core/src/provider-registry.ts`
- `packages/core/src/provider-runtime.ts`
- `packages/core/src/cost-budget.ts`
- `packages/core/src/provider-conformance.ts`
- CI: PR #36 post-merge Run `53116772631` (Ubuntu + Windows, `npm run verify`, tests 1269 / suites 269 / fail 0); PR #37 docs-only baseline sync Run `53123625145`.

Code evidence references (verified against current HEAD):
- `packages/contracts/src/provider.ts:7-208` — adapter/factory/capability/model/message/request/response/event contracts.
- `packages/core/src/provider-registry.ts:90-195` — factory registration, adapter creation, contract compatibility gate.
- `packages/core/src/provider-runtime.ts:974` `resolveRoute()`; `:1063` `routes()`; `:1344` `invoke()`; `:1389` `stream()`; dispatches to one adapter.
- `packages/core/src/provider-runtime.ts:760-815` — on-demand `checkHealth()` over created adapters; observation only, no persistence or routing enforcement.
- `packages/core/src/provider-runtime.ts:102-156,324-458,504-524` — timeout, cancellation, error categorization; `RETRYABLE_CATEGORIES` declares retryable categories but no retry loop.
- `packages/core/src/cost-budget.ts:172-370` — `estimateCost`, `checkBudget`, in-memory `UsageTracker`; no durable ledger, atomic reservation, reconciliation, or pre-dispatch gate.
- `packages/core/src/provider-conformance.ts:573-647` — conformance checks.
- `packages/core/src/provider-runtime.ts:695-1289` — adapter lifecycle (create/replace/dispose/lease, refresh).
- `packages/cli/src/providers/anthropic-messages-provider.ts` — isolated, unregistered prototype (`anthropic.messages`, version `0.1.0`, `CONTRACT_VERSION = "1.1.0"`).

## 2. Six-domain status

| # | Domain | Status | Evidence | Gap |
|---|---|---|---|---|
| 1 | Provider Registry & Adapter Lifecycle | PARTIAL | `provider-registry.ts:90-195`; `provider-runtime.ts:695-1289` | No governed provider records/state history from spec §1; no persisted status (HEALTHY/DEGRADED/QUARANTINED). |
| 2 | Unified Provider Routing & Capability Matching | PARTIAL | `provider-runtime.ts:626-639,974,1063,1344,1389` | No policy candidate filtering, decision record, or equivalent fallback (`PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md:20-38`). |
| 3 | Fallback / Retry / Circuit Breaker | PARTIAL | `provider-runtime.ts:50-55` RETRYABLE_CATEGORIES; timeout/cancel/error categorization; `:1344-1523` dispatch | No retry loop, circuit state (CLOSED/OPEN/HALF_OPEN), or route failover in dispatch. Retryable flags exist but no retry execution. |
| 4 | Provider Health Check & Recovery | PARTIAL | `provider-runtime.ts:760-815` on-demand `checkHealth()` | Observation only; no persisted health state, no routing enforcement, no recovery action. |
| 5 | Unified Provider Contract | PARTIAL | `contracts/src/provider.ts:7-208`; `provider-registry.ts:158`; conformance `:573-647` | Canonical multimodal/provenance vocabulary open (`ADR-REGISTER.md:33`, OPEN-PROVIDER-SCHEMA). |
| 6 | Budget Governance | PARTIAL | `cost-budget.ts:172-370` estimateCost/checkBudget/in-memory UsageTracker | No durable ledger, atomic reservation, reconciliation, or pre-dispatch gate; `invoke` dispatch path has none. |

Cross-domain notes:
- OmniRoute independence: PARTIAL. OmniRoute skills adapter is a CLI tool/agent integration, not a core provider dependency; direct dispatch exists; equivalent direct-vs-aggregator behavior not established.
- H1 Integrated Acceptance: MISSING. Capability mismatch, outage fallback, retry jitter, breaker recovery, budget-exhaustion blocking not evidenced.
- No Level D (live integration) evidence exists; synthetic fixtures are not real API validation.

## 3. ADR preconditions (open, non-blocking for scaffolding)

| ADR | Status | Relevance |
|---|---|---|
| ADR-002 API transport/streaming protocol | OPEN | H1 transport binding |
| ADR-004 identity/auth/secret storage | OPEN | credential handling |
| ADR-005 policy representation/evaluation | OPEN | routing governance |
| ADR-007 provider adapter canonical request/response/event schema | OPEN | contract closure |
| ADR-024 routing/default route | Accepted (additive only) | does not establish P01 policy routing |
| ADR-036 cost tracking | Accepted (in-memory only) | excludes persistence |
| ADR-038 SQLite concurrency | Accepted | storage serialization baseline |

Constraints: `OPEN-PROVIDER-SCHEMA` and `OPEN-IDENTITY` remain open; registry scaffolding may proceed per `WAVE-PLAN.md:13`. Do not invent canonical claims, credentials, or policy semantics beyond accepted ADRs. Persistence/atomic reservation needs explicit design (ledger authority/scope, idempotency, reservation expiry/release/reconciliation, price provenance/currency, unknown-cost behavior).

## 4. Dependency order P01-1 → P01-5

- **P01-1 (this report):** read-only research and evidence index. Status: DONE.
- **P01-2 Routing Governance:** canonical capability matching, routing decision engine, provider records/state history. Depends on contracts (`provider.ts`) and registry/runtime. Acceptance: capability mismatch tests pass; routing decision record emitted; policy candidate filtering verified.
- **P01-3 Reliability:** bounded classified retry with jitter, circuit breaker (CLOSED/OPEN/HALF_OPEN), health recovery, failover. Depends on P01-2 (fallback targets). Acceptance: outage fallback; rate-limit retry with jitter; circuit breaker recovery; fault-injection tests.
- **P01-4 Budget Governance:** durable usage/pricing provenance, atomic reservations, reconciliation, pre-dispatch gate. Depends on P01-2 (pre-dispatch gate). Acceptance: atomic budget exhaustion blocks dispatch; reconciliation tests.
- **P01-5 H1 Integrated Acceptance:** end-to-end capability mismatch, outage fallback, retry jitter, breaker recovery, budget-exhaustion blocking. Depends on P01-2/3/4. Acceptance: all acceptance scenarios pass; `npm run verify` clean; independent review.

Shortest dependency chain: P01-2 → P01-3 → P01-4 → P01-5. P01-3 and P01-4 can overlap after P01-2's routing decision interface is fixed.

## 5. Known limitations (non-blocking)

- No Level D (live) provider evidence; synthetic fixtures only.
- Anthropic Messages prototype is isolated and unregistered; not production support.
- `provider@1.1.0` unchanged; no schema bump.
- H1 Integrated Acceptance MISSING.
- OmniRoute independence not established by existing evidence.
- No persistence/atomic reservation design accepted yet.

## 6. Next executable task

**P01-2 Routing Governance** — implement canonical capability matching and a routing decision engine with provider state history, behind the existing contracts. Start with contracts owner `packages/contracts/src/provider.ts` and Core owner `packages/core/src/provider-runtime.ts`, preserve explicit dispatch until governed filtering is separately tested. Requires closing `OPEN-PROVIDER-SCHEMA` before claiming verified semantics.
