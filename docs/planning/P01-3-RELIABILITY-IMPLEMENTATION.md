# P01-3 Reliability — Implementation

Branch: feat/p01-3-reliability (to be created)
Baseline: feat/p01-2-routing-governance at ff2e7ac (P01-2 committed)
Decisions: D0-D6 approved in P01-3-RELIABILITY-DECISION-PACKAGE.md (2027-01-02).

## Scope

Opt-in reliability policy (D0: default off, unchanged dispatch behavior). When enabled:
- bounded retry: retryable failures only (retryable flag or rate-limit/timeout/unavailable), maxRetries retries (default 2), full-jitter backoff (defaults 200ms base, 5s cap).
- per-provider circuit breaker (D3): CLOSED -> OPEN after 5 consecutive retryable failures within a 60s window, OPEN 30s, HALF_OPEN single probe; success closes, failure reopens; non-retryable errors do not count.
- streams: no retry after the first token (D1/D2).
- failover (D4): with the new `ProviderInvokeOptions.autoRoute` flag, invoke/stream widen the pinned model to same-model candidates in discovery order, skipping disabled providers; explicit selection (autoRoute unset) is preserved.
- health stays observation-only (D5).

## Code evidence

- packages/core/src/provider-runtime.ts: ResolvedReliabilityPolicy/normalizeReliabilityPolicy; BreakerState; breakerGate/recordBreakerSuccess/recordBreakerFailure/clearBreakerProbe; backoffDelayMs/delay; resolveDispatchTargets; executeInvoke/executeStream; invokeWithReliability/streamWithReliability.
- packages/contracts/src/provider.ts: ProviderInvokeOptions.autoRoute (additive runtime option).
- provider@1.1.0 unchanged; no new named exports in @nexus/core (policy types are internal).

## Tests

packages/core/test/provider-runtime-service.test.ts: P01-3 reliability suite (9 tests):
1. disabled policy keeps single-attempt behavior;
2. retryable failures are retried with jitter before success (3 attempts);
3. non-retryable failures are not retried;
4. circuit opens and later calls fail fast without adapter invocation;
5. half-open probe recovers and closes the circuit;
6. autoRoute failover selects the next same-model provider;
7. explicit selection is preserved without autoRoute;
8. stream is not retried after the first token;
9. stream is retried when it fails before the first token.

Result: 46 pass / 0 fail in provider-runtime-service.test.ts (37 pre-existing + 9 P01-3).

## Verification

npm run verify exit 0: format:check passed (324 files); lint passed (63 source files); tests 1356, suites 279, pass 1356, fail 0. git diff --check exit 0.

## Known limits

- breaker state is in-memory only; resets on process restart.
- autoRoute candidates require created adapters with refreshed catalogs; no global attempt budget across targets.
- checkHealth remains observation-only; no health-based quarantine in v1.
- no budget integration (P01-4).
