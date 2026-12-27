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
  totalPer1k?: number;            // when set, prices totalTokens (or input+output)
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
}
interface BudgetLimit {
  maxTotalTokens?: number;
  maxEstimatedCost?: number;
}
interface BudgetCheckResult {
  exceeded: boolean;
  totalTokens: number;
  estimatedCost?: number;
  reasons: readonly string[];    // e.g. "totalTokens:123>100", "estimatedCost:1.5>1"
}

function estimateCost(usage: ProviderTokenUsage, pricing: ModelPricing): number;
function summarizeUsage(
  records: readonly UsageRecord[],
  pricing?: Readonly<Record<string, ModelPricing>>,
): CostSummary[];
function checkBudget(
  records: readonly UsageRecord[],
  limit: BudgetLimit,
  pricing?: Readonly<Record<string, ModelPricing>>,
): BudgetCheckResult;
class UsageTracker {
  record(record: UsageRecord): number;
  records(): readonly UsageRecord[];
  summary(pricing?: Readonly<Record<string, ModelPricing>>): CostSummary[];
  check(limit: BudgetLimit, pricing?: Readonly<Record<string, ModelPricing>>): BudgetCheckResult;
  reset(): void;
}
```

### 2. Rules

- `estimateCost`: `totalPer1k` prices `totalTokens ?? input+output` when set; otherwise input/output per-1k rates apply to their own counters. Missing rates or missing token counts contribute 0; negatives clamp to 0.
- `summarizeUsage`: groups by `providerId` then `modelId`; pricing lookup key `${providerId}/${modelId}` then bare `providerId`; `estimatedCost` undefined when no pricing matches; all token counts coerced to >= 0.
- `checkBudget`: sums all records; `reasons` non-empty exactly when exceeded (`"totalTokens:N>M"` / `"estimatedCost:X>Y"`).
- `UsageTracker`: in-memory only; `reset()` clears all records.

## Conformance

- `packages/core/test/cost-budget.test.ts` — 17 tests, all pass.
- `packages/core/src/index.ts` — +1 re-export line (`export * from "./cost-budget.js";`).
- Boundary-pin tests in `tests/wave-0{2,3,4}-boundaries.test.ts` hardcode prior-wave file counts/export lists and treat `cost-budget.ts` as an unexpected addition; these need updating to include the Wave 05 H4 module (reported, not edited per additive-only scope).

## Risks / gaps

- Pricing is caller-supplied and not persisted or versioned; stale pricing silently changes `estimatedCost`.
- `UsageTracker` is in-memory only; no `SessionStore`/DB persistence (intentional per additive scope).
- Negative/NaN/Infinite token counts are coerced to 0 rather than rejected.
