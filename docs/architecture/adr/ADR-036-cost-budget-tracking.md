# ADR-036: Cost & Budget Tracking (token usage estimation and budget checks)

- Status: Accepted
- Date: 2026-12-27
- Wave: 05 (Token/API cost stats + budget)
- Owner: H4 (Cost & Budget Engineer)

## Context

Wave 02-D/E provider request events carry `ProviderTokenUsage` (inputTokens / outputTokens / totalTokens) in completed responses, but nothing converts usage into an estimated cost or enforces a per-call/cumulative budget. Operators and callers that supply their own model pricing must re-implement per-1k token arithmetic, grouping by provider/model, and budget evaluation in every consumer.

## Decision

Add one additive core module, `packages/core/src/cost-budget.ts`, re-exported from `@nexus/core` with a single `export * from "./cost-budget.js";` line. No new package, no new contract, no version bump, no runtime dependency (imports only `@nexus/contracts` types). Caller supplies prices; this module never reads `process.env` or config.

### 1. Public API

```ts
interface ModelPricing {
  inputPer1k?: number;
  outputPer1k?: number;
  totalPer1k?: number;
}
interface UsageRecord {
  providerId: string;
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  timestamp: string;
}
interface CostSummary {
  providerId: string;
  modelId?: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCost?: number;
  costStatus?: "complete" | "partial" | "unavailable";
}
interface BudgetLimit {
  maxTotalTokens?: number;
  maxEstimatedCost?: number;
}
interface BudgetCheckResult {
  exceeded: boolean;
  totalTokens: number;
  estimatedCost?: number;
  costStatus?: "complete" | "partial" | "unavailable";
  reasons: readonly string[];
}
```

Functions: `estimateCost(usage, pricing)`, `summarizeUsage(records, pricing?)`, `checkBudget(records, limit, pricing?)`. `UsageTracker` is an in-memory recorder with `record`, `records`, `summary`, `check` and `reset`.

### 2. Pricing and estimate semantics

- `totalPer1k`, when supplied, prices `totalTokens`; if totalTokens is absent, input + output is used.
- Otherwise, input and output counters are priced independently using `inputPer1k` and `outputPer1k`.
- Missing rates and missing token counts contribute zero to the raw `estimateCost()` result. Negative, NaN and infinite token counters are normalized to zero by that raw estimator.
- Every supplied rate must be finite and non-negative. `estimateCost()` throws `ValidationError` for an invalid rate.
- Pricing lookup for summaries/checks uses `${providerId}/${modelId}` first, then `providerId`.

### 3. Cost coverage and fail-closed budgets

`CostStatus` is a runtime result value (not a separately exported public type):

- `complete`: all usage in the assessed records is covered by valid pricing and sufficient token counters.
- `partial`: some usage is priced, but the estimate is only a lower bound.
- `unavailable`: no usage could be priced.

When a pricing map is supplied, `summarizeUsage()` includes `costStatus` per provider/model bucket. `estimatedCost` is omitted if nothing in the bucket could be priced; a partial value may be present as a lower bound.

When `maxEstimatedCost` is enabled, `checkBudget()` fails closed when usage is present and pricing is omitted or does not cover all usage. It returns `exceeded: true` with `estimatedCost:incomplete`, even if the priced portion is below the limit. It also fails closed for invalid token counters and invalid (negative or non-finite) budget limits. If a partial priced amount exceeds the limit, both the over-limit reason and `estimatedCost:incomplete` are reported. Token-only budgets remain independent of pricing.

A token counter that is negative or non-finite adds `totalTokens:invalid-usage` when a token limit is enabled, and `estimatedCost:incomplete` when a cost limit is enabled. Invalid limits produce `totalTokens:invalid-limit` or `estimatedCost:invalid-limit`. Finite aggregate overflow is treated as incomplete/unavailable rather than as a zero-cost pass.

### 4. Tests and consequences

- `packages/core/test/cost-budget.test.ts` covers raw estimation, provider/model grouping, pricing fallback, coverage statuses, fail-closed behavior, invalid usage/rates/limits and tracker lifecycle.
- Pricing is caller-supplied and is not persisted or versioned; stale pricing can change estimates.
- `UsageTracker` is in-memory only; no `SessionStore`/DB persistence (intentional per additive scope).
