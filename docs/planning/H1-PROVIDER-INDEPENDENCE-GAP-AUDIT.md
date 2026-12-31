# H1 Provider Independence — Gap Audit

**Baseline:** `db43c342632c8bfad1c2edcb26c632aa58b9e671` (`origin/main`, 2027-01-01 local audit snapshot). Implementation delta and verification below are against this baseline.

## Capability matrix

| Capability | Status | Evidence / gap |
| --- | --- | --- |
| Provider registry and adapter lifecycle | PARTIAL | `packages/core/src/provider-registry.ts:90-170` registers factories, creates and validates adapters; `packages/core/src/provider-runtime.ts:1022-1085` tracks adapter lifecycle. No governed provider records/state history from spec §1. |
| Provider contracts and compatibility | PARTIAL | `packages/contracts/src/provider.ts:51-66` defines adapter/factory; `packages/core/src/provider-registry.ts:158` gates contract compatibility; conformance checks in `packages/core/src/provider-conformance.ts:573-647`. Canonical multimodal/provenance vocabulary remains open (`docs/planning/ADR-REGISTER.md:33`). |
| Unified routing and capability matching | PARTIAL | `packages/core/src/provider-runtime.ts:879-960` parses/resolves explicit/default provider/model routes; `:1243-1285` dispatches to one adapter. No policy candidate filtering, decision record, or equivalent fallback (`docs/specifications/PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md:20-38`). |
| Provider reliability | PARTIAL | Request timeout/cancel and error categorization exist (`packages/core/src/provider-runtime.ts:339-395,399-434,504-524`). Runtime now exposes on-demand `checkHealth()` over created adapters (`packages/core/src/provider-runtime.ts:729-785`); this is observation only, not persisted health state or routing enforcement. No retry loop, circuit state, or route failover in dispatch (`:1243-1341`). |
| Cost and budget governance | PARTIAL | `estimateCost`, `checkBudget`, and in-memory `UsageTracker` exist (`packages/core/src/cost-budget.ts:172-369`). No durable ledger, atomic reservation, reconciliation, or pre-dispatch gate; `invoke` dispatch path has none (`packages/core/src/provider-runtime.ts:1243-1272`). |
| OmniRoute independence | PARTIAL | OmniRoute skills adapter is a CLI tool/agent integration (`packages/cli/src/omniroute-skills.ts:29-50,107-120`), not a core provider dependency. Direct provider dispatch exists. Equivalent direct-vs-aggregator provider behavior is not established by this evidence. |
| H1 integrated acceptance | MISSING | P01 requires capability mismatch, outage fallback, retry jitter, breaker recovery, and budget-exhaustion blocking (`docs/planning/WAVE-PLAN.md:23-25`); no evidence these end-to-end acceptance paths pass. No H1 integration command run in this audit. |

## Implementation delta and verification

- Added `ProviderRuntime.checkHealth(providerId?)`: probes one created adapter or performs a sequential sweep of created adapters. Before each probe, it confirms the adapter is still the current runtime instance; an adapter disposed or replaced after the sweep starts is skipped and omitted from the result. An in-flight probe is protected by the existing adapter activity lease, so disposal/replacement waits for it. Batch probing is fail-fast: the first thrown or malformed result aborts the sweep and discards results gathered so far. Unsupported hooks return `undefined`; invalid results and thrown hooks raise `ProviderError`. This does not create adapters, persist health, change `Kernel.health()`, or alter routing.
- Known limit: the existing `ProviderAdapter.healthCheck()` contract has no signal/timeout. A never-settling adapter probe remains pending and consequently holds its lifecycle lease; adding bounded cancellation requires a separate contract change.
- Validation on implementation HEAD `5e1a0bb83996c8861c96f62866b3d83c16f3c636`: `npm ci` passed (12 packages audited, 0 vulnerabilities); `npm run verify` passed (format, lint, build, typecheck; **1208 tests passed, 0 failed**). Focused service suite: 27/27. These are local results, not CI evidence.
## Decisions and constraints

- Existing accepted ADR-024 is additive routing/default-route and reference echo-adapter scope; it does not establish P01 policy routing (`docs/architecture/adr/ADR-024-provider-routing-and-reference-adapter.md:23-25,115-121`). ADR-036 explicitly keeps cost tracking in-memory and excludes persistence (`docs/architecture/adr/ADR-036-cost-budget-tracking.md:79-83`).
- `OPEN-PROVIDER-SCHEMA` and `OPEN-IDENTITY` remain open (`docs/planning/ADR-REGISTER.md:30,33`). The roadmap also lists API transport, identity, policy, and provider schema as open H1 inputs (`docs/planning/IMPLEMENTATION-ROADMAP.md:51,59`). They are not authorization to invent canonical claims, credentials, or policy semantics. Resolve the relevant decisions before binding/enforcing those semantics; registry scaffolding may proceed as P01 states (`docs/planning/WAVE-PLAN.md:13`).
- Persistence/atomic reservation changes need an explicit design decision covering ledger authority/scope, idempotency, reservation expiry/release/reconciliation, price provenance/currency, and unknown-cost behavior. Do not retrofit this into the existing in-memory tracker without that decision.
- Historical Wave 05 “H1 Vendor Provider” is distinct from proposed roadmap H1/P01. The vendor adapter already exists under `packages/cli/src/providers/vendor-provider.ts`; avoid overlapping that worktree or claiming its existence satisfies P01 governance.

## Suggested implementation order and ownership

1. **Health observation (bounded first slice):** `ProviderRuntime` on-demand probes over the existing adapter method; owns `packages/core/src/provider-runtime.ts` and focused tests in `packages/core/test/provider-runtime-service.test.ts`. No routing enforcement or new status vocabulary.
2. **Canonical capabilities/routing:** contracts owner `packages/contracts/src/provider.ts`; Core owner `packages/core/src/provider-runtime.ts` and routing tests. Requires closing `OPEN-PROVIDER-SCHEMA` before claiming verified semantics. Preserve explicit dispatch until governed filtering is separately tested.
3. **Reliability:** Core dispatch path and provider runtime tests, with fault-injection coverage. Define retry safety/idempotency before retrying potentially billable requests; no transparent retry after ambiguous completion.
4. **Budget ledger:** Efficiency arithmetic in `packages/core/src/cost-budget.ts`; persistence interface/migration owned by `packages/infrastructure/src` and its tests; dispatch integration only after reservation contract and authorization semantics are accepted. Keep adapter implementations out of billing authority.
5. **Integration:** CLI composition and provider simulators only after the Core contracts settle; test direct provider and optional OmniRoute paths independently.

**Audit boundary:** This matrix distinguishes source-present foundations from the P01 gates. `PARTIAL` does not imply H1 acceptance. Local/CI verification must be attached to the exact implementation SHA; no PR merge or H1-complete claim follows from this audit.
