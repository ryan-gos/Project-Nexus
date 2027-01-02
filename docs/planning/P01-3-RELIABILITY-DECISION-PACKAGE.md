# P01-3 Reliability — Decision Package

Status: D0-D6 approved; P01-3 implemented and merged to `main` via PR #39. No provider schema bump or new provider registration was introduced.

Baseline: `feat/p01-2-routing-governance` at `ff2e7ac` (P01-2 committed).

## 1. Scope

Bounded classified retry with jitter, circuit breaker (CLOSED/OPEN/HALF_OPEN), health recovery as telemetry, and failover to an eligible candidate. Acceptance from P01-1: outage fallback; rate-limit retry with jitter; breaker recovery; fault-injection tests.

## 2. Out of scope

- No `provider` contract change or schema bump.
- No breaker/retry persistence across process restarts (in-memory only).
- No budget integration (P01-4) or cost-aware routing.
- No retry after the first stream token; no failover after streaming starts.
- No new top-level package or system; implementation stays inside `@nexus/core` provider runtime.

## 3. Historical baseline evidence (P01-2, before P01-3 implementation)

The following observations describe the P01-2 baseline before P01-3 was implemented. They are historical evidence, not a statement of the current post-merge runtime:

- `packages/core/src/provider-runtime.ts:50` — `RETRYABLE_CATEGORIES` = `rate-limit`, `timeout`, `unavailable`.
- `provider-runtime.ts:514` — stream errors keep the adapter-supplied `retryable` flag, else the category allowlist.
- `provider-runtime.ts:782` — `checkHealth` is observation-only; no persisted status or routing enforcement.
- At this baseline, no retry loop, breaker state, or failover path existed in the runtime (P01-2 added capability filtering and decision records only).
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

D0-D6 were approved on 2027-01-02. The implementation was merged to `main` through PR #39 on 2027-01-03 (GitHub merged_at: 2027-01-02T16:08:50Z). The final PR head was `20bce9305953adbc1d0be9c46f227527d9378a41`; the P01-3 implementation originated at `6069940d3cd36b9952b52599b7c09e839f730ecb` and includes the follow-up stream breaker accounting fix. Merge commit: `a55fdd0e182bf5e3fa60e2c2e3fc4adf1dd75dd3`. CI Run #183 (`53320336734`) completed successfully on the final PR head, with Ubuntu and Windows jobs both `success`. Review thread `PRRT_kwDOWicjD87LXGOb` is resolved and not outdated. The merged behavior remains opt-in, with full-jitter bounded retries, per-provider in-memory circuit breaker, no retry/failover after the first stream event, and same-model autoRoute failover. `checkHealth` remains observation-only.

## 5. Stop condition

P01-3 implementation was authorized after explicit approval of D0–D6, completed, and merged through PR #39. The original implementation gate is satisfied. P01-4 depends on the pre-dispatch interface; P01-5 depends on P01-3/P01-4. P01-4 remains a separate planning item and is not authorized by this record.
