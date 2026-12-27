import type { ProviderTokenUsage } from "@nexus/contracts";

/** Caller-supplied pricing for one model. Per-1k token rates in caller currency units. */
export interface ModelPricing {
  inputPer1k?: number;
  outputPer1k?: number;
  /** When set, cost is derived from totalTokens (or input+output) at this single rate. */
  totalPer1k?: number;
}

/** One provider call's usage, optionally tagged with a model. */
export interface UsageRecord {
  providerId: string;
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  timestamp: string;
}

/** Aggregated usage and estimated cost for one provider/model bucket. */
export interface CostSummary {
  providerId: string;
  modelId?: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCost?: number;
}

/** Token / cost thresholds evaluated by `checkBudget`. */
export interface BudgetLimit {
  maxTotalTokens?: number;
  maxEstimatedCost?: number;
}

export interface BudgetCheckResult {
  exceeded: boolean;
  totalTokens: number;
  estimatedCost?: number;
  reasons: readonly string[];
}

/**
 * Converts a `ProviderTokenUsage` (or any optional-token shape) into a
 * `UsageRecord`-compatible token triple with negatives coerced to 0.
 */
export function normalizeTokens(usage: ProviderTokenUsage): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
} {
  const input = coerceNonNegative(usage.inputTokens);
  const output = coerceNonNegative(usage.outputTokens);
  const total =
    usage.totalTokens !== undefined
      ? coerceNonNegative(usage.totalTokens)
      : input + output;
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

function coerceNonNegative(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value;
}

/**
 * Estimates cost for one usage sample from caller-supplied pricing.
 * `totalPer1k` (when set) prices totalTokens (or input+output); otherwise
 * input/output rates apply to their own counters. Missing rates or missing
 * token counts contribute 0; negative estimates clamp to 0.
 */
export function estimateCost(usage: ProviderTokenUsage, pricing: ModelPricing): number {
  const tokens = normalizeTokens(usage);
  let cost = 0;
  if (pricing.totalPer1k !== undefined) {
    cost += tokens.totalTokens * (pricing.totalPer1k / 1000);
  } else {
    if (pricing.inputPer1k !== undefined) {
      cost += tokens.inputTokens * (pricing.inputPer1k / 1000);
    }
    if (pricing.outputPer1k !== undefined) {
      cost += tokens.outputTokens * (pricing.outputPer1k / 1000);
    }
  }
  return cost < 0 ? 0 : cost;
}

/**
 * Groups usage records by providerId (then modelId) and sums tokens and calls.
 * `estimatedCost` is present only when pricing is supplied and matches the
 * bucket; the pricing lookup tries `${providerId}/${modelId}` first, then the
 * bare `providerId` key. Token counts are coerced to >= 0.
 */
export function summarizeUsage(
  records: readonly UsageRecord[],
  pricing?: Readonly<Record<string, ModelPricing>>,
): CostSummary[] {
  const buckets = new Map<string, CostSummary & { modelId: string | undefined }>();
  for (const record of records) {
    const key = record.providerId + "\u0000" + (record.modelId ?? "");
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        providerId: record.providerId,
        modelId: record.modelId,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.calls += 1;
    bucket.inputTokens += coerceNonNegative(record.inputTokens);
    bucket.outputTokens += coerceNonNegative(record.outputTokens);
    bucket.totalTokens +=
      record.totalTokens !== undefined
        ? coerceNonNegative(record.totalTokens)
        : coerceNonNegative(record.inputTokens) + coerceNonNegative(record.outputTokens);
  }
  const summaries = [...buckets.values()];
  if (pricing !== undefined) {
    for (const summary of summaries) {
      const entry = lookupPricing(pricing, summary.providerId, summary.modelId);
      if (entry !== undefined) {
        summary.estimatedCost = estimateCost(
          {
            inputTokens: summary.inputTokens,
            outputTokens: summary.outputTokens,
            totalTokens: summary.totalTokens,
          },
          entry,
        );
      }
    }
  }
  return summaries.map(({ providerId, modelId, calls, inputTokens, outputTokens, totalTokens, estimatedCost }) => ({
    providerId,
    modelId,
    calls,
    inputTokens,
    outputTokens,
    totalTokens,
    ...(estimatedCost !== undefined ? { estimatedCost } : {}),
  }));
}

function lookupPricing(
  pricing: Readonly<Record<string, ModelPricing>>,
  providerId: string,
  modelId: string | undefined,
): ModelPricing | undefined {
  if (modelId !== undefined) {
    const full = pricing[providerId + "/" + modelId];
    if (full !== undefined) return full;
  }
  return pricing[providerId];
}

/**
 * Sums all records and evaluates the budget limit. Returns
 * `{ exceeded, totalTokens, estimatedCost?, reasons }` where `reasons` is
 * non-empty exactly when exceeded, e.g. `"totalTokens:123>100"`,
 * `"estimatedCost:1.5>1"`. `estimatedCost` is present only when pricing
 * matched at least one provider/model bucket.
 */
export function checkBudget(
  records: readonly UsageRecord[],
  limit: BudgetLimit,
  pricing?: Readonly<Record<string, ModelPricing>>,
): BudgetCheckResult {
  const summaries = summarizeUsage(records, pricing);
  let totalTokens = 0;
  let estimatedCost: number | undefined;
  for (const summary of summaries) {
    totalTokens += summary.totalTokens;
    if (summary.estimatedCost !== undefined) {
      estimatedCost = (estimatedCost ?? 0) + summary.estimatedCost;
    }
  }
  const reasons: string[] = [];
  if (limit.maxTotalTokens !== undefined && totalTokens > limit.maxTotalTokens) {
    reasons.push(`totalTokens:${totalTokens}>${limit.maxTotalTokens}`);
  }
  if (estimatedCost !== undefined && limit.maxEstimatedCost !== undefined && estimatedCost > limit.maxEstimatedCost) {
    reasons.push(`estimatedCost:${estimatedCost}>${limit.maxEstimatedCost}`);
  }
  const result: BudgetCheckResult = { exceeded: reasons.length > 0, totalTokens, reasons };
  if (estimatedCost !== undefined) result.estimatedCost = estimatedCost;
  return result;
}

/**
 * In-memory usage tracker (Wave 05). Records usage samples and derives
 * summaries / budget checks from them. Not persistent; `reset()` clears all
 * records.
 */
export class UsageTracker {
  private readonly entries: UsageRecord[] = [];

  /** Appends one usage record; returns the record count. */
  record(record: UsageRecord): number {
    this.entries.push(record);
    return this.entries.length;
  }

  /** Snapshot of the recorded usage records. */
  records(): readonly UsageRecord[] {
    return this.entries.slice();
  }

  /** Grouped usage summary; see `summarizeUsage`. */
  summary(pricing?: Readonly<Record<string, ModelPricing>>): CostSummary[] {
    return summarizeUsage(this.entries, pricing);
  }

  /** Budget evaluation over all records; see `checkBudget`. */
  check(limit: BudgetLimit, pricing?: Readonly<Record<string, ModelPricing>>): BudgetCheckResult {
    return checkBudget(this.entries, limit, pricing);
  }

  /** Drops all records. */
  reset(): void {
    this.entries.length = 0;
  }
}
