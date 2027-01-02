# P01-3 Reliability — Implementation

Branch: `feat/p01-3-reliability` (implementation branch; merged to `main` through PR #39)
Baseline: `feat/p01-2-routing-governance` at `ff2e7ac` (P01-2 committed)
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

## Merge record

- Status: **MERGED** to `main` through [PR #39](https://github.com/ryan-gos/Project-Nexus/pull/39).
- Merge date: 2027-01-03 (GitHub `merged_at`: `2027-01-02T16:08:50Z`).
- Source branch: `feat/p01-3-reliability`.
- Final PR head SHA: `20bce9305953adbc1d0be9c46f227527d9378a41`.
- P01-3 implementation commit before the final accounting correction: `6069940d3cd36b9952b52599b7c09e839f730ecb`.
- Follow-up fix commit: `20bce9305953adbc1d0be9c46f227527d9378a41` (`fix(core): keep non-retryable stream failures out of breaker accounting`).
- Merge commit / post-merge `main` HEAD at verification: `a55fdd0e182bf5e3fa60e2c2e3fc4adf1dd75dd3`.
- Merge source: GitHub merge commit `a55fdd0e182bf5e3fa60e2c2e3fc4adf1dd75dd3`, parents `4cf8dda1af955a6c0405e0454f396f1d3c06ea5f` (pre-merge `main`) and `20bce9305953adbc1d0be9c46f227527d9378a41` (PR head).
- CI: Run #183 / `53320336734`, `completed / success`; `verify (ubuntu-latest)` and `verify (windows-latest)` both `success`, validated against the final PR head SHA above.
- Review: thread `PRRT_kwDOWicjD87LXGOb` is `is_resolved=true`, `is_outdated=false`. The submitted GitHub review remains `COMMENTED` rather than `APPROVED` because the connected review identity was the PR author; this identity limitation is recorded, not misrepresented as an approval.
- Scope guard: this merge includes P01-2 and P01-3 as the PR's dependency chain. P01-2 semantics were not changed by the P01-3 follow-up fix. No P01-4 implementation was included or started by this merge.
- Follow-up planning TODO: prepare and review the P01-4 Budget Integration decision package before any P01-4 implementation. This is a planning item only, not authorization to begin P01-4 code.

## 5. Completion / stop condition

The original stop condition was to begin implementation only after explicit approval of D0–D6. That approval was granted on 2027-01-02; implementation, focused fault-injection tests, `npm run verify`, and the PR #39 merge are complete. This gate is satisfied and no further P01-3 implementation work is implied. P01-4 remains a separate planning item; this record does not authorize P01-4 implementation.
