# P01-2 Routing Governance — Implementation

Branch: feat/p01-2-routing-governance
Baseline: origin/main at 4cf8dda1af955a6c0405e0454f396f1d3c06ea5f
Decisions: implemented per proposed D1–D7 in P01-2-ROUTING-GOVERNANCE-DECISION-PACKAGE.md; explicit approval record still required before acceptance.

## Scope

- Deterministic capability filter using existing provider@1.1.0 fields.
- First eligible provider in discovery order.
- Explicit provider/model wins; failure returns explicit error, no silent fallback.
- Only explicitly disabled providers excluded; health/quarantine deferred to P01-3.
- Structured Routing Decision Record without secrets.
- No fallback, retry, circuit breaker, health enforcement, budget ledger, or provider schema change.

## Code evidence

- packages/core/src/provider-runtime.ts: RoutingRequirement, RoutingDecision interfaces; meetsRoutingRequirement filter; resolveRoutingDecision method; isProviderDisabled/disableProvider/enableProvider.
- Existing resolveRoute/routes preserved.

## Tests

packages/core/test/provider-runtime-service.test.ts: P01-2 routing governance suite:
1. all hard requirements satisfied -> first eligible provider selected;
2. missing hard requirement -> excluded with reason, no candidate;
3. unknown capability -> not satisfying hard requirement;
4. multiple eligible providers -> discovery order;
5. disabled provider skipped;
6. explicit provider preserved and fails loudly on unmet requirements;
7. decision record without secrets.

Result: 37 pass / 0 fail in provider-runtime-service.test.ts (7 suites; 31 pre-existing + the 6-test P01-2 suite).

## Verification

npm run verify exit 0: format:check passed 321 files; lint passed 63 source files; tests 1347, suites 278, pass 1347, fail 0. git diff --check exit 0.

## Known limits

- Routing decision does not persist health state; P01-3 owns health enforcement.
- No cost/latency ranking; deterministic discovery order only.
- provider@1.1.0 unchanged.
- Anthropic prototype unregistered.
