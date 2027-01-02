# P01-3 Reliability — Decision Package

Status: draft for explicit approval. No code, schema, ADR, or provider registration changed.

Baseline: `feat/p01-2-routing-governance` at `ff2e7ac` (P01-2 committed).

## 1. Scope

Bounded classified retry with jitter, circuit breaker (CLOSED/OPEN/HALF_OPEN), health recovery as telemetry, and failover to an eligible candidate. Acceptance from P01-1: outage fallback; rate-limit retry with jitter; breaker recovery; fault-injection tests.

## 2. Out of scope

- No `provider` contract change or schema bump.
- No breaker/retry persistence across process restarts (in-memory only).
- No budget integration (P01-4) or cost-aware routing.
- No retry after the first stream token; no failover after streaming starts.
- No new top-level package or system; implementation stays inside `@nexus/core` provider runtime.

## 3. Current evidence

- `packages/core/src/provider-runtime.ts:50` — `RETRYABLE_CATEGORIES` = `rate-limit`, `timeout`, `unavailable`.
- `provider-runtime.ts:514` — stream errors keep the adapter-supplied `retryable` flag, else the category allowlist.
- `provider-runtime.ts:782` — `checkHealth` is observation-only; no persisted status or routing enforcement.
- No retry loop, breaker state, or failover path exists in the runtime (P01-2 added capability filtering and decision records only).
- P01-2 decision records expose candidates in discovery order; explicit provider/model remains authoritative.

## 4. Decisions

0. D0 enablement: opt-in reliability policy with default off (current behavior unchanged) vs always-on. Recommend opt-in via `ProviderRuntime` options; no default behavior change.
1. D1 retry eligibility: honor explicit `retryable` and the category allowlist only; never retry `invalid-request`, auth, content-policy, cancellation, or post-stream failures. Recommend allowlist + flag, no broad retry.
2. D2 budget and timing: max 2 retries (3 attempts) per logical request; exponential backoff with full jitter (base 200ms, cap 5s); no new per-attempt timeout beyond the caller's. Recommend these bounds as defaults, configurable.
3. D3 breaker: per-provider, in-memory; CLOSED -> OPEN after 5 consecutive retryable failures in 60s; OPEN 30s; HALF_OPEN single probe; success closes, failure reopens. Non-retryable errors do not count. Recommend per-provider, non-persistent.
4. D4 failover: on retry exhaustion, fail over once to the next candidate in the P01-2 decision record; no new candidate selection and no re-budget per target. Recommend include failover; Option B (no failover) remains available.
5. D5 health integration: errors drive the breaker; `checkHealth` stays telemetry/observation and does not auto-quarantine in v1. Recommend A; health-based exclusion is a later decision.
6. D6 observability: log/meter attempts, backoff, breaker transitions, and failover targets; no secrets or provider payloads. Recommend structured logs + existing metrics hooks.

## 5a. Status note (post-implementation)

D0-D6 approved by user on 2027-01-02 and implemented on branch feat/p01-3-reliability (uncommitted at time of writing): opt-in reliability policy, maxRetries with full-jitter backoff, per-provider circuit breaker (CLOSED/OPEN/HALF_OPEN), stream no-retry after the first token, and autoRoute same-model failover. CheckHealth remains observation-only.

## 5. Stop condition

Implementation starts only after explicit approval of D0–D6. Then: new branch, focused fault-injection tests, `npm run verify`, independent review, and a final report. P01-4 depends on the pre-dispatch interface; P01-5 depends on P01-3/P01-4.
