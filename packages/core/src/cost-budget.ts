import { ValidationError, type ProviderTokenUsage } from "@nexus/contracts";

/**
 * How much of the usage an estimate covers: `"complete"` (all of it),
 * `"partial"` (the estimated cost is only a lower bound) or `"unavailable"`
 * (nothing could be priced).
 */
type CostStatus = "complete" | "partial" | "unavailable";

/**
 * Caller-supplied pricing for one model. Per-1k token rates in caller currency
 * units; every supplied rate must be finite and non-negative.
 */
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
  /** Present only when pricing is supplied. */
  costStatus?: CostStatus;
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
  /** Present when pricing is supplied or `maxEstimatedCost` is set. */
  costStatus?: CostStatus;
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

/** True when a supplied number is not a finite, non-negative value. */
function isInvalidAmount(value: number | undefined): boolean {
  return value !== undefined && !(Number.isFinite(value) && value >= 0);
}

function hasInvalidRate(pricing: ModelPricing): boolean {
  return (
    isInvalidAmount(pricing.inputPer1k) ||
    isInvalidAmount(pricing.outputPer1k) ||
    isInvalidAmount(pricing.totalPer1k)
  );
}

function hasInvalidTokens(usage: ProviderTokenUsage): boolean {
  return (
    isInvalidAmount(usage.inputTokens) ||
    isInvalidAmount(usage.outputTokens) ||
    isInvalidAmount(usage.totalTokens)
  );
}

/**
 * Coverage of one usage sample by validated pricing. `priced` means a rate
 * applied to at least one token; `complete` means all of it is accounted for.
 */
function assessCoverage(
  usage: ProviderTokenUsage,
  pricing: ModelPricing,
): { priced: boolean; complete: boolean } {
  const { inputTokens, outputTokens, totalTokens } = usage;
  const tokens = normalizeTokens(usage);
  const hasSplit = inputTokens !== undefined && outputTokens !== undefined;
  const splitSum = tokens.inputTokens + tokens.outputTokens;
  const valid = !hasInvalidTokens(usage);

  if (pricing.totalPer1k !== undefined) {
    const known = totalTokens !== undefined ? tokens.totalTokens >= splitSum : hasSplit;
    return { priced: tokens.totalTokens > 0, complete: valid && known };
  }

  const inputCovered = tokens.inputTokens === 0 || pricing.inputPer1k !== undefined;
  const outputCovered = tokens.outputTokens === 0 || pricing.outputPer1k !== undefined;
  // Every token must be attributable to the input or the output counter.
  const attributed = totalTokens !== undefined ? tokens.totalTokens <= splitSum : hasSplit;
  const reported = inputTokens !== undefined || outputTokens !== undefined || totalTokens === 0;
  const priced =
    (tokens.inputTokens > 0 && pricing.inputPer1k !== undefined) ||
    (tokens.outputTokens > 0 && pricing.outputPer1k !== undefined);
  return {
    priced,
    complete: valid && reported && attributed && inputCovered && outputCovered,
  };
}

function combineStatus(priced: boolean, complete: boolean): CostStatus {
  if (complete) return "complete";
  return priced ? "partial" : "unavailable";
}

/** Sums the applicable rates over normalized tokens; rates must be validated. */
function priceTokens(usage: ProviderTokenUsage, pricing: ModelPricing): number {
  const tokens = normalizeTokens(usage);
  if (pricing.totalPer1k !== undefined) {
    return tokens.totalTokens * (pricing.totalPer1k / 1000);
  }
  let cost = 0;
  if (pricing.inputPer1k !== undefined) {
    cost += tokens.inputTokens * (pricing.inputPer1k / 1000);
  }
  if (pricing.outputPer1k !== undefined) {
    cost += tokens.outputTokens * (pricing.outputPer1k / 1000);
  }
  return cost;
}

/**
 * Estimates cost for one usage sample from caller-supplied pricing.
 * `totalPer1k` (when set) prices totalTokens (or input+output); otherwise
 * input/output rates apply to their own counters.
 *
 * The result carries no completeness information: missing rates or missing
 * token counts contribute 0 and invalid token counts are coerced to 0, so it
 * may be a lower bound. Use `checkBudget` or `summarizeUsage` (`costStatus`)
 * to enforce or report budgets.
 *
 * @throws ValidationError when a supplied rate is negative or not finite.
 */
export function estimateCost(usage: ProviderTokenUsage, pricing: ModelPricing): number {
  if (hasInvalidRate(pricing)) {
    throw new ValidationError("Model pricing rates must be finite and non-negative", {
      details: { reason: "invalid-pricing" },
    });
  }
  return priceTokens(usage, pricing);
}

/**
 * Groups usage records by providerId (then modelId) and sums tokens and calls.
 * The pricing lookup tries `${providerId}/${modelId}` first, then the bare
 * `providerId` key. When pricing is supplied, each summary has a `costStatus`,
 * assessed record by record; `estimatedCost` is omitted when nothing in the
 * bucket could be priced, including when the matched entry has an invalid
 * rate. Token counts are coerced to >= 0.
 */
export function summarizeUsage(
  records: readonly UsageRecord[],
  pricing?: Readonly<Record<string, ModelPricing>>,
): CostSummary[] {
  const buckets = new Map<string, CostSummary & { modelId: string | undefined }>();
  const coverage = new Map<CostSummary, { priced: boolean; complete: boolean }>();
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
    if (pricing !== undefined) {
      const entry = lookupPricing(pricing, record.providerId, record.modelId);
      const usable = entry !== undefined && !hasInvalidRate(entry);
      const assessed = usable ? assessCoverage(record, entry) : { priced: false, complete: false };
      const previous = coverage.get(bucket) ?? { priced: false, complete: true };
      coverage.set(bucket, {
        priced: previous.priced || assessed.priced,
        complete: previous.complete && assessed.complete,
      });
    }
  }
  const summaries = [...buckets.values()];
  if (pricing !== undefined) {
    for (const summary of summaries) {
      const entry = lookupPricing(pricing, summary.providerId, summary.modelId);
      const { priced, complete } = coverage.get(summary)!;
      let status = combineStatus(priced, complete);
      // Huge finite counts can overflow a bucket total; normalizing would then
      // price the infinite total as 0, so such a bucket is not priced at all.
      if (hasInvalidTokens(summary)) {
        status = "unavailable";
      } else if (entry !== undefined && status !== "unavailable") {
        const cost = priceTokens(summary, entry);
        summary.estimatedCost = cost;
        if (!Number.isFinite(cost)) status = "partial";
      }
      summary.costStatus = status;
    }
  }
  return summaries.map(
    ({ providerId, modelId, calls, inputTokens, outputTokens, totalTokens, estimatedCost, costStatus }) => ({
      providerId,
      modelId,
      calls,
      inputTokens,
      outputTokens,
      totalTokens,
      ...(estimatedCost !== undefined ? { estimatedCost } : {}),
      ...(costStatus !== undefined ? { costStatus } : {}),
    }),
  );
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
 * Sums all records and evaluates the budget limit. `reasons` is non-empty
 * exactly when exceeded, e.g. `"totalTokens:123>100"`, `"estimatedCost:1.5>1"`.
 * `estimatedCost` is the priced part only; `costStatus` says whether it covers
 * all usage.
 *
 * An enabled limit fails closed:
 * - a limit that is negative or not finite: `"<limit>:invalid-limit"`
 * - a token count that is negative or not finite:
 *   `"totalTokens:invalid-usage"` / `"estimatedCost:incomplete"`
 * - `maxEstimatedCost` with supplied pricing that does not cover all usage:
 *   `"estimatedCost:incomplete"`
 *
 * Compatibility: when the `pricing` argument is omitted altogether,
 * `maxEstimatedCost` is not enforced against missing prices; the result has
 * `costStatus: "unavailable"`. Pass `{}` to fail closed with no known prices.
 */
export function checkBudget(
  records: readonly UsageRecord[],
  limit: BudgetLimit,
  pricing?: Readonly<Record<string, ModelPricing>>,
): BudgetCheckResult {
  const summaries = summarizeUsage(records, pricing);
  const invalidUsage = records.some(hasInvalidTokens);
  let totalTokens = 0;
  let estimatedCost: number | undefined;
  let priced = false;
  let complete = pricing !== undefined || records.length === 0;
  for (const summary of summaries) {
    totalTokens += summary.totalTokens;
    if (summary.estimatedCost !== undefined) {
      estimatedCost = (estimatedCost ?? 0) + summary.estimatedCost;
      priced = true;
    }
    if (summary.costStatus !== "complete") complete = false;
  }
  if (estimatedCost !== undefined && !Number.isFinite(estimatedCost)) complete = false;
  const costStatus = combineStatus(priced, complete);

  const reasons: string[] = [];
  const { maxTotalTokens, maxEstimatedCost } = limit;
  if (maxTotalTokens !== undefined) {
    if (isInvalidAmount(maxTotalTokens)) {
      reasons.push("totalTokens:invalid-limit");
    } else {
      if (totalTokens > maxTotalTokens) reasons.push(`totalTokens:${totalTokens}>${maxTotalTokens}`);
      if (invalidUsage) reasons.push("totalTokens:invalid-usage");
    }
  }
  if (maxEstimatedCost !== undefined) {
    if (isInvalidAmount(maxEstimatedCost)) {
      reasons.push("estimatedCost:invalid-limit");
    } else {
      if (estimatedCost !== undefined && estimatedCost > maxEstimatedCost) {
        reasons.push(`estimatedCost:${estimatedCost}>${maxEstimatedCost}`);
      }
      if (invalidUsage || (pricing !== undefined && costStatus !== "complete")) {
        reasons.push("estimatedCost:incomplete");
      }
    }
  }
  const result: BudgetCheckResult = { exceeded: reasons.length > 0, totalTokens, reasons };
  if (estimatedCost !== undefined) result.estimatedCost = estimatedCost;
  if (pricing !== undefined || maxEstimatedCost !== undefined) result.costStatus = costStatus;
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
