# Wave 05 — Cost & Budget Tracking (H4)

**Status:** Implemented
**Scope:** additive cost estimation, usage grouping, and budget checks in `@nexus/core`
**ADR:** [ADR-036](../../architecture/adr/ADR-036-cost-budget-tracking.md)

## Delivered

| Area | Location |
| --- | --- |
| Cost estimation, usage summarization, budget checks | `packages/core/src/cost-budget.ts` |
| Public re-export | `packages/core/src/index.ts` (+1 line) |
| Unit tests | `packages/core/test/cost-budget.test.ts` |
| Architecture decision record | `docs/architecture/adr/ADR-036-cost-budget-tracking.md` |

## New additive API surface

`@nexus/core` (`cost-budget.ts`):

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

Functions: `estimateCost(usage, pricing)`, `summarizeUsage(records, pricing?)`, and `checkBudget(records, limit, pricing?)`. `UsageTracker` provides `record`, `records`, `summary`, `check`, and `reset`; it is in-memory only.

## Behavior notes

- Pricing lookup: `${providerId}/${modelId}` first, then bare `providerId`.
- `totalPer1k`, when present, prices `totalTokens` (or input + output if total is absent); otherwise input/output rates apply separately.
- `estimateCost()` is a raw estimate: missing rates or token counts contribute zero, and invalid token counters are normalized to zero. It throws `ValidationError` if any supplied price is negative, NaN or infinite. Use the coverage status from summaries/budget checks when completeness matters.
- `summarizeUsage()` reports `costStatus` when a pricing map is supplied: `complete` means all usage is covered; `partial` means only a lower bound is priced; `unavailable` means no usage could be priced. Missing pricing is not represented as a zero-cost estimate. Invalid token data or invalid matched rates prevent a complete estimate. Complete coverage requires both input and output counters; if total is also supplied, it must equal their sum. When total is absent and both split counters are present, total is derived from them. Missing split counters are not assumed to be zero.
- `checkBudget()` fails closed when `maxEstimatedCost` is enabled but pricing is missing or incomplete: `exceeded: true` and reason `estimatedCost:incomplete`. It also fails closed for invalid usage counters or invalid/non-finite/negative limits. Token-only budgets do not require pricing. A priced lower bound can still be reported in `estimatedCost`, but cannot make an incomplete cost budget pass.
- Token counters in summaries are normalized to non-negative values; invalid input is separately treated as incomplete by budget checks. Non-finite aggregate totals/costs cannot pass a cost budget.

## Risks / gaps

- Pricing is caller-supplied; not persisted or versioned.
- `UsageTracker` is in-memory only; no DB/SessionStore persistence (intentional per additive scope).
