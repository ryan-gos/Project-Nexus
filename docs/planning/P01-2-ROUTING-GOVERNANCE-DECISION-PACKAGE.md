# P01-2 Routing Governance — Decision Package

Date: 2027-01-02
Baseline: `origin/main` at `4cf8dda1af955a6c0405e0454f396f1d3c06ea5f`
Scope: read-only decision package only. No routing implementation, provider contract bump, ADR acceptance, or provider registration was performed.

## 1. Relevant existing constraints (evidence)

- `docs/planning/OPEN-PROVIDER-SCHEMA-EVALUATION.md`: Option C (additive hybrid) is recommended for evaluation, not accepted; details remain open: content-part variants, URI/artifact semantics, stream event envelope, tool-call fragment identity, usage vocabulary, contract version/migration schedule, capability taxonomy and freshness. Capability taxonomy/freshness is explicitly still open.
- `docs/planning/WAVE-PLAN.md:29`: P01 includes capability matching, routing policy, fallback, retry, circuit breaker, health probes, atomic reservation. It permits registry scaffolding while `OPEN-PROVIDER-SCHEMA` remains open.
- `docs/planning/H1-PROVIDER-INDEPENDENCE-GAP-AUDIT.md`: routing and capability matching are PARTIAL; no policy candidate filtering, decision record, or equivalent fallback. Existing dispatch is `resolveRoute()`/`routes()`/`invoke()`/`stream()`.
- `docs/architecture/adr/ADR-005-unified-nexus-error.md`: ADR-005 is the accepted unified `NexusError` error model. It is not a policy or routing ADR and does not need routing-policy revision.
- `docs/architecture/adr/ADR-024-provider-routing-and-reference-adapter.md`: accepted routing/default-route and echo-adapter scope; explicitly additive and not P01 policy routing.
- `docs/architecture/adr/ADR-036-cost-budget-tracking.md`: accepted cost tracking is in-memory; persistence excluded.
- `docs/specifications/PROVIDER-REGISTRY-ROUTING-AND-COST-SPECIFICATION.md:9-45`: provider records/states, capability normalization, routing request/decision fields, candidate filtering, ranking, reservation, decision record.
- `packages/contracts/src/provider.ts:7-208`: current provider contracts; `provider@1.1.0` unchanged.
- `packages/core/src/provider-runtime.ts:626-639,974,1063,1344,1389`: current route resolution and single-adapter dispatch; no governed candidate filtering or decision record.

## 2. Decision items

### D1 — Routing Policy semantics and source

- Existing evidence: WAVE-PLAN requires routing policies; no accepted policy schema/ADR. `ADR-024` only covers additive routing/default route. `OPEN-PROVIDER-SCHEMA` does not define policy semantics.
- Undetermined: whether the initial policy is (a) caller-supplied requirements only, (b) static repository configuration, or (c) a policy engine contract.
- Options:
  - A. Caller-supplied requirements with deterministic filtering. No new config, no engine. Behavior: only hard requirements on the request drive selection; ranking is deterministic.
  - B. Static config policy (priority tables, allowed providers). Behavior: workspace config controls ordering; requires config schema and version.
  - C. Full policy engine (versioned rules, obligations). Behavior: largest scope, requires ADR and policy contract.
- Impact: A reuses runtime and avoids new top-level concepts; B/C add configuration and contract surface.
- P01-3 dependency: reliability fallback needs a stable candidate/decision interface; A provides it soonest.

### D2 — Capability matching rules

- Existing evidence: `provider.ts` has model modality/boolean capabilities; evaluation says exact capability taxonomy/freshness remains open (`OPEN-PROVIDER-SCHEMA-EVALUATION.md` §8).
- Undetermined: which requirements are hard vs soft; how unknown capability is treated.
- Options:
  - A. Hard requirements only from existing fields (modality, tool call, streaming, structured output); unknown = not satisfying hard requirement.
  - B. Soft preference scoring using same fields; unknown = low score, may be selected.
  - C. Versioned capability registry with observation time/confidence; blocked until schema decision.
- Recommendation: A for first slice; C later after `OPEN-PROVIDER-SCHEMA` closes.

### D3 — Provider priority and selection

- Existing evidence: `resolveRoute()`/`routes()` return current route(s); no ranking policy; ADR-024 additive only.
- Undetermined: deterministic order when multiple candidates satisfy requirements.
- Options:
  - A. Preserve existing discovery order and first eligible candidate; no latency/cost ranking.
  - B. Rank by explicit configured priority only (requires config).
  - C. Rank by cost/latency estimate (requires pricing/latency data; P01-4 dependency).
- Recommendation: A for first slice; B/C later.

### D4 — Unavailable provider handling

- Existing evidence: health is observation-only; no persisted status or routing enforcement (`provider-runtime.ts:760-815`). P01-3 owns retry/circuit/failover.
- Undetermined: whether P01-2 excludes unavailable providers or leaves to P01-3.
- Options:
  - A. P01-2 excludes only explicitly disabled providers; health/quarantine enforcement deferred to P01-3.
  - B. P01-2 excludes providers with last health probe failure.
  - C. P01-2 includes full health state model.
- Recommendation: A. Do not preempt P01-3; no persisted health state exists yet.

### D5 — Explicit provider vs automatic routing precedence

- Existing evidence: existing `invoke`/`stream` accept a provider/model request; explicit selection is current behavior.
- Undetermined: whether explicit provider can be overridden by policy.
- Options:
  - A. Explicit provider/model wins; automatic routing only when provider omitted.
  - B. Policy may override explicit selection.
  - C. Both combined with policy veto.
- Recommendation: A; preserves existing behavior and avoids silent model substitution.

### D6 — Schema version compatibility and extension

- Existing evidence: `provider@1.1.0`; evaluation recommends additive minor version candidate `1.2.0` only subject to compatibility tests and Open decision.
- Undetermined: whether P01-2 can introduce new fields now.
- Options:
  - A. No schema change for P01-2; use existing `provider@1.1.0` fields only.
  - B. Add optional routing fields now (requires contract version bump and compatibility matrix).
  - C. Full canonical v1.2 now (blocked by OPEN-PROVIDER-SCHEMA).
- Recommendation: A. P01-2 must not bump the provider contract.

## 3. Minimal deliverable proposal

For P01-2 implementation after approval:

1. Add a pure routing filter using existing `provider@1.1.0` model capability fields and caller hard requirements.
2. Preserve explicit provider/model selection as authoritative.
3. Produce a decision record containing: requested requirements, candidate set, exclusion reasons, selected route, timestamp.
4. Keep deterministic discovery-order selection; no new policy engine, config schema, or ranking service.
5. Do not implement fallback, retry, circuit breaker, or health persistence (P01-3).
6. Do not add new provider contract fields or bump `provider@1.1.0`.

## 4. Decisions approved by user (2027-01-02)

1. D1 source: approved Option A (caller requirements, no policy engine) for first slice.
2. D2 unknown capabilities: approved "unknown does not satisfy a hard requirement".
3. D3 selection: approved deterministic existing order (first eligible) until a ranking decision exists.
4. D4 unavailable providers: approved deferring health/quarantine enforcement to P01-3.
5. D5 explicit selection: approved explicit provider/model takes precedence over automatic routing.
6. D6 schema: approved no provider contract change for P01-2.
7. Decision record visibility: approved returning decision metadata to caller vs internal-only logging (no secrets).

## 5. ADR-005 and OPEN-PROVIDER-SCHEMA closure

- ADR-005 (unified error model) does not need routing revision; no policy semantics are defined there.
- OPEN-PROVIDER-SCHEMA cannot be closed by P01-2 alone. Closure needs the evaluation's open items resolved: content-part variants, URI/artifact semantics, stream event envelope, tool-call fragment identity, usage vocabulary, contract version/migration schedule, capability taxonomy/freshness.
- If routing policy is accepted, record it in an accepted ADR or formal policy decision; do not treat this package or a passing test as acceptance.

## 6. Shortest implementation plan after approval

1. Contracts: no change (or only internal runtime types).
2. Runtime: capability filter + deterministic selection + decision record, preserving explicit selection.
3. Tests: capability mismatch, unknown capability, explicit-provider precedence, disabled-provider exclusion, decision record contents.
4. Verification: targeted core tests plus existing `npm run verify` when implementation changes behavior.
5. Stop before P01-3 (no retry/circuit/failover).

## 7. Dependencies after P01-2

- P01-3 Reliability depends on P01-2 candidate/decision interface.
- P01-4 Budget Governance depends on P01-2 pre-dispatch selection interface (and separate reservation design).
- P01-5 H1 Integrated Acceptance depends on P01-2/P01-3/P01-4.

## 8a. Status note (post-implementation)

D1–D7 were approved by user on 2027-01-02 and are committed on `feat/p01-2-routing-governance` with this package: capability filter, deterministic first-eligible selection, explicit-provider precedence, disabled-provider exclusion, and a secret-free decision record. `npm run verify` passes (1347 pass / 0 fail). Acceptance still requires merge and integration verification; section 8 remains the stop condition until then.

## 8. Stop condition

Decision package completed. D1–D7 approved by user on 2027-01-02. The implementation and this package are committed on `feat/p01-2-routing-governance`; no provider contract change or provider registration. Merge and integration verification are still required before acceptance.
