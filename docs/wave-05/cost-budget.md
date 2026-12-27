# Wave 05 — Cost & Budget Tracking (H4)

**Status:** Implemented
**Scope:** additive cost estimation, usage grouping, and budget checks in `@nexus/core`
**ADR:** [ADR-036](../../architecture/adr/ADR-036-cost-budget-tracking.md)

## Delivered

| Area | Location |
| --- | --- |
| Cost estimation, usage summarization, budget checks | `packages/core/src/cost-budget.ts` |
| Public re-export | `packages/core/src/index.ts` (+1 line) |
| Unit tests | `packages/core/test/cost-budget.test.ts` (17 tests, all pass) |
| Architecture decision record | `docs/architecture/adr/ADR-036-cost-budget-tracking.md` |
| Wave 05 feature doc | `docs/wave-05/cost-budget.md` |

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
}
interface BudgetLimit {
  maxTotalTokens?: number;
  maxEstimatedCost?: number;
}
interface BudgetCheckResult {
  exceeded: boolean;
  totalTokens: number;
  estimatedCost?: number;
  reasons: readonly string[];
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

## Behavior notes

- Pricing lookup: `${providerId}/${modelId}` first, then bare `providerId`; no pricing found → `estimatedCost` undefined.
- `totalPer1k` (when set) prices `totalTokens ?? input+output`; otherwise input/output per-1k rates apply separately.
- Missing token counts / missing rates contribute 0; negatives clamp to 0; `UsageTracker` is in-memory only.

## Test counts

- `packages/core/test/cost-budget.test.ts`: 4 suites, 17 tests, 0 failures.
- Full `npm run verify` test run: 958 pass / 12 fail — all 12 failures are pre-existing boundary-pin tests in `tests/wave-0{2,3,4}-boundaries.test.ts` that hardcode prior-wave file counts/export lists and treat `cost-budget.ts` as an unexpected additive module (reported, not edited per additive-only scope).

## Risks / gaps

- Pricing is caller-supplied; not persisted or versioned.
- `UsageTracker` is in-memory only (no DB/SessionStore persistence, intentional per additive scope).
- Negative/NaN/Infinite token counts coerce to 0 rather than rejecting.
