import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  estimateCost,
  summarizeUsage,
  checkBudget,
  UsageTracker,
  type ModelPricing,
  type UsageRecord,
  type CostSummary,
  type BudgetLimit,
  type BudgetCheckResult,
} from "@nexus/core";

describe("estimateCost", () => {
  const pricing: ModelPricing = { inputPer1k: 2, outputPer1k: 3 };

  it("prices input and output per 1k", () => {
    assert.strictEqual(estimateCost({ inputTokens: 1000, outputTokens: 1000 }, pricing), 5);
  });

  it("uses totalPer1k when set", () => {
    const totalPricing: ModelPricing = { totalPer1k: 4 };
    assert.strictEqual(estimateCost({ inputTokens: 2000, outputTokens: 3000 }, totalPricing), 20);
    assert.strictEqual(
      estimateCost({ inputTokens: 1000, outputTokens: 1000 }, { totalPer1k: 4 }),
      8,
    );
  });

  it("missing tokens and missing rates contribute 0", () => {
    assert.strictEqual(estimateCost({}, pricing), 0);
    assert.strictEqual(estimateCost({ inputTokens: 1000 }, {}), 0);
    assert.strictEqual(estimateCost({ totalTokens: 1000 }, {}), 0);
  });

  it("negatives clamp to 0", () => {
    assert.strictEqual(estimateCost({ inputTokens: -500 }, pricing), 0);
    assert.strictEqual(estimateCost({ inputTokens: 1000, outputTokens: -2000 }, pricing), 2);
    const negTotal: ModelPricing = { totalPer1k: 1 };
    assert.strictEqual(estimateCost({ totalTokens: -1000 }, negTotal), 0);
  });

  it("totalTokens falls back to input+output when absent", () => {
    assert.strictEqual(estimateCost({ inputTokens: 1000, outputTokens: 1000 }, { totalPer1k: 4 }), 8);
  });
});

describe("summarizeUsage", () => {
  const records: UsageRecord[] = [
    { providerId: "acme", modelId: "chat-large", inputTokens: 100, outputTokens: 50, totalTokens: 150, timestamp: "2026-01-01T00:00:00Z" },
    { providerId: "acme", modelId: "chat-large", inputTokens: 200, outputTokens: 100, totalTokens: 300, timestamp: "2026-01-01T00:01:00Z" },
    { providerId: "acme", modelId: "chat-small", inputTokens: 50, outputTokens: 25, timestamp: "2026-01-01T00:02:00Z" },
    { providerId: "other", inputTokens: 10, outputTokens: 5, totalTokens: 15, timestamp: "2026-01-01T00:03:00Z" },
    { providerId: "acme", inputTokens: 5, outputTokens: 5, totalTokens: 10, timestamp: "2026-01-01T00:04:00Z" },
  ];

  it("groups by providerId then modelId", () => {
    const summaries = summarizeUsage(records);
    assert.strictEqual(summaries.length, 4);
    const large = summaries.find((s) => s.providerId === "acme" && s.modelId === "chat-large")!;
    assert.strictEqual(large.calls, 2);
    assert.strictEqual(large.inputTokens, 300);
    assert.strictEqual(large.outputTokens, 150);
    assert.strictEqual(large.totalTokens, 450);
    const noModel = summaries.find((s) => s.providerId === "acme" && s.modelId === undefined)!;
    assert.strictEqual(noModel.totalTokens, 10);
  });

  it("estimatedCost undefined without pricing", () => {
    const summaries = summarizeUsage(records);
    assert.ok(summaries.every((s) => s.estimatedCost === undefined));
  });

  it("pricing key: full key then provider fallback", () => {
    const pricing: Record<string, ModelPricing> = {
      "acme/chat-large": { inputPer1k: 2, outputPer1k: 3 },
      "other": { inputPer1k: 1 },
    };
    const summaries = summarizeUsage(records, pricing);
    const large = summaries.find((s) => s.providerId === "acme" && s.modelId === "chat-large")!;
    // 300*2/1000 + 150*3/1000 = 0.6 + 0.45 = 1.05
    assert.strictEqual(large.estimatedCost, 1.05);
    const small = summaries.find((s) => s.providerId === "acme" && s.modelId === "chat-small")!;
    assert.strictEqual(small.estimatedCost, undefined);
    const other = summaries.find((s) => s.providerId === "other")!;
    assert.strictEqual(other.estimatedCost, 0.01); // 10*1/1000
  });

  it("coerces negatives to 0", () => {
    const negatives: UsageRecord[] = [
      { providerId: "a", inputTokens: -50, outputTokens: -50, totalTokens: -100, timestamp: "2026-01-01T00:00:00Z" },
    ];
    const summaries = summarizeUsage(negatives);
    assert.deepStrictEqual(summaries[0], { providerId: "a", modelId: undefined, calls: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });

  it("empty input returns empty array", () => {
    assert.deepStrictEqual(summarizeUsage([]), []);
  });
});

describe("checkBudget", () => {
  const records: UsageRecord[] = [
    { providerId: "a", modelId: "m", inputTokens: 100, outputTokens: 100, totalTokens: 200, timestamp: "2026-01-01T00:00:00Z" },
  ];

  it("not exceeded", () => {
    const result = checkBudget(records, { maxTotalTokens: 500 });
    assert.strictEqual(result.exceeded, false);
    assert.strictEqual(result.totalTokens, 200);
    assert.deepStrictEqual(result.reasons, []);
  });

  it("exceeded with reasons", () => {
    const result = checkBudget(records, { maxTotalTokens: 100 });
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.reasons.length, 1);
    assert.match(result.reasons[0], /^totalTokens:200>100$/);
  });

  it("estimated cost exceeded", () => {
    const pricing: Record<string, ModelPricing> = { "a/m": { inputPer1k: 2, outputPer1k: 3 } };
    const result = checkBudget(records, { maxEstimatedCost: 0.1 }, pricing);
    assert.strictEqual(result.exceeded, true);
    assert.ok(result.estimatedCost !== undefined);
    assert.match(result.reasons[0], /^estimatedCost:/);
  });

  it("omitted pricing fails a cost limit closed", () => {
    const result = checkBudget(records, { maxEstimatedCost: 0.1 });
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.estimatedCost, undefined);
    assert.strictEqual(result.costStatus, "unavailable");
    assert.deepStrictEqual(result.reasons, ["estimatedCost:incomplete"]);
  });

  it("empty input", () => {
    const result = checkBudget([], { maxTotalTokens: 10 });
    assert.strictEqual(result.exceeded, false);
    assert.strictEqual(result.totalTokens, 0);
    assert.deepStrictEqual(result.reasons, []);
  });
});

describe("UsageTracker", () => {
  it("record / records / reset lifecycle", () => {
    const tracker = new UsageTracker();
    const n = tracker.record({ providerId: "a", modelId: "m", inputTokens: 10, outputTokens: 10, totalTokens: 20, timestamp: "2026-01-01T00:00:00Z" });
    assert.strictEqual(n, 1);
    assert.strictEqual(tracker.records().length, 1);
    tracker.reset();
    assert.strictEqual(tracker.records().length, 0);
    assert.deepStrictEqual(tracker.summary(), []);
  });

  it("summary and check delegate", () => {
    const tracker = new UsageTracker();
    tracker.record({ providerId: "a", modelId: "m", inputTokens: 100, outputTokens: 100, totalTokens: 200, timestamp: "2026-01-01T00:00:00Z" });
    const result = tracker.check({ maxTotalTokens: 50 });
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.totalTokens, 200);
    const summary = tracker.summary();
    assert.strictEqual(summary[0].calls, 1);
    tracker.reset();
    assert.strictEqual(tracker.check({ maxTotalTokens: 1 }).exceeded, false);
  });
});

describe("checkBudget fail-closed", () => {
  const at = "2026-01-01T00:00:00Z";
  const usage = (tokens: Partial<UsageRecord> = { inputTokens: 1000, outputTokens: 1000 }): UsageRecord => ({
    providerId: "a",
    modelId: "m",
    timestamp: at,
    ...tokens,
  });
  const full: Record<string, ModelPricing> = { "a/m": { inputPer1k: 2, outputPer1k: 3 } };

  it("normal complete estimate", () => {
    const result = checkBudget([usage()], { maxEstimatedCost: 10 }, full);
    assert.strictEqual(result.exceeded, false);
    assert.strictEqual(result.estimatedCost, 5);
    assert.strictEqual(result.costStatus, "complete");
    assert.strictEqual(summarizeUsage([usage()], full)[0].costStatus, "complete");
  });

  it("partial pricing: a used counter has no rate", () => {
    const result = checkBudget([usage()], { maxEstimatedCost: 10 }, { "a/m": { inputPer1k: 2 } });
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.estimatedCost, 2);
    assert.strictEqual(result.costStatus, "partial");
    assert.deepStrictEqual(result.reasons, ["estimatedCost:incomplete"]);
  });

  it("partial pricing: one of two models has no entry", () => {
    const records = [usage(), { ...usage(), modelId: "unknown" }];
    const result = checkBudget(records, { maxEstimatedCost: 10 }, full);
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.costStatus, "partial");
  });

  it("partial estimate: records lacking the split counters are not hidden by bucket totals", () => {
    const records = [usage(), usage({ totalTokens: 1_000_000 })];
    const result = checkBudget(records, { maxEstimatedCost: 10 }, full);
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.costStatus, "partial");
  });

  it("partial estimate: total tokens beyond input+output are unpriced", () => {
    const records = [usage({ inputTokens: 1000, outputTokens: 1000, totalTokens: 9000 })];
    assert.strictEqual(checkBudget(records, { maxEstimatedCost: 10 }, full).exceeded, true);
  });

  it("partial estimate: record with no token counts", () => {
    const result = checkBudget([usage({})], { maxEstimatedCost: 10 }, full);
    assert.strictEqual(result.exceeded, true);
    assert.notStrictEqual(result.costStatus, "complete");
  });

  it("entirely missing pricing is not zero cost", () => {
    const unmatched: Record<string, ModelPricing>[] = [{}, { "a/m": {} }, { other: { totalPer1k: 1 } }];
    for (const pricing of unmatched) {
      const result = checkBudget([usage()], { maxEstimatedCost: 10 }, pricing);
      assert.strictEqual(result.exceeded, true, JSON.stringify(pricing));
      assert.strictEqual(result.estimatedCost, undefined, JSON.stringify(pricing));
      assert.strictEqual(result.costStatus, "unavailable", JSON.stringify(pricing));
    }
  });

  it("omitted pricing fails a cost limit closed", () => {
    const result = checkBudget([usage()], { maxEstimatedCost: 10 });
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.costStatus, "unavailable");
    assert.strictEqual(result.estimatedCost, undefined);
    assert.deepStrictEqual(result.reasons, ["estimatedCost:incomplete"]);
  });

  it("token-only budgets do not require pricing", () => {
    const result = checkBudget([usage()], { maxTotalTokens: 2000 });
    assert.strictEqual(result.exceeded, false);
    assert.strictEqual(result.totalTokens, 2000);
    assert.deepStrictEqual(result.reasons, []);
  });

  it("zero-token counters need no rate", () => {
    const records = [usage({ inputTokens: 1000, outputTokens: 0 })];
    const result = checkBudget(records, { maxEstimatedCost: 10 }, { "a/m": { inputPer1k: 2 } });
    assert.strictEqual(result.exceeded, false);
    assert.strictEqual(result.costStatus, "complete");
  });

  it("NaN / Infinity / negative usage cannot bypass either budget", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1_000_000]) {
      for (const field of ["inputTokens", "outputTokens", "totalTokens"] as const) {
        const records = [usage({ inputTokens: 1000, outputTokens: 1000, [field]: bad })];
        const label = field + "=" + String(bad);
        assert.strictEqual(checkBudget(records, { maxEstimatedCost: 10 }, full).exceeded, true, "cost " + label);
        assert.strictEqual(checkBudget(records, { maxEstimatedCost: 10 }).exceeded, true, "no pricing " + label);
        assert.strictEqual(checkBudget(records, { maxTotalTokens: 1e9 }).exceeded, true, "tokens " + label);
      }
    }
  });

  it("NaN / Infinity / negative budget limits fail closed", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      assert.strictEqual(checkBudget([usage()], { maxEstimatedCost: bad }, full).exceeded, true, "cost " + String(bad));
      assert.strictEqual(checkBudget([usage()], { maxTotalTokens: bad }).exceeded, true, "tokens " + String(bad));
      assert.strictEqual(checkBudget([], { maxEstimatedCost: bad }, full).exceeded, true, "empty " + String(bad));
    }
  });

  it("NaN / Infinity / negative prices are rejected", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -2]) {
      for (const field of ["inputPer1k", "outputPer1k", "totalPer1k"] as const) {
        const pricing = { "a/m": { inputPer1k: 2, outputPer1k: 3, [field]: bad } };
        const label = field + "=" + String(bad);
        const result = checkBudget([usage()], { maxEstimatedCost: 10 }, pricing);
        assert.strictEqual(result.exceeded, true, label);
        assert.strictEqual(result.estimatedCost, undefined, label);
        assert.strictEqual(result.costStatus, "unavailable", label);
        assert.throws(() => estimateCost({ inputTokens: 1000 }, pricing["a/m"]), { name: "ValidationError" }, label);
      }
    }
  });

  it("over budget", () => {
    const result = checkBudget([usage()], { maxEstimatedCost: 4 }, full);
    assert.strictEqual(result.exceeded, true);
    assert.deepStrictEqual(result.reasons, ["estimatedCost:5>4"]);
  });

  it("over budget on the priced part alone reports both reasons", () => {
    const result = checkBudget([usage()], { maxEstimatedCost: 1 }, { "a/m": { inputPer1k: 2 } });
    assert.deepStrictEqual(result.reasons, ["estimatedCost:2>1", "estimatedCost:incomplete"]);
  });

  it("exact budget boundary is not exceeded", () => {
    const result = checkBudget([usage()], { maxEstimatedCost: 5, maxTotalTokens: 2000 }, full);
    assert.strictEqual(result.exceeded, false);
    assert.deepStrictEqual(result.reasons, []);
  });

  it("zero limit with no usage is not exceeded", () => {
    assert.strictEqual(checkBudget([], { maxEstimatedCost: 0, maxTotalTokens: 0 }, full).exceeded, false);
  });

  it("overflowing totals fail closed even at a zero rate", () => {
    const records = [usage({ totalTokens: 1e308 }), usage({ totalTokens: 1e308 })];
    for (const rate of [0, 1]) {
      const result = checkBudget(records, { maxEstimatedCost: 10 }, { "a/m": { totalPer1k: rate } });
      assert.strictEqual(result.exceeded, true);
      assert.strictEqual(result.costStatus, "unavailable");
      assert.strictEqual(result.estimatedCost, undefined);
    }
  });

  it("UsageTracker.check fails closed too", () => {
    const tracker = new UsageTracker();
    tracker.record(usage());
    const result = tracker.check({ maxEstimatedCost: 10 });
    assert.strictEqual(result.exceeded, true);
    assert.strictEqual(result.costStatus, "unavailable");
    assert.deepStrictEqual(result.reasons, ["estimatedCost:incomplete"]);
  });
});

describe("token count consistency", () => {
  const timestamp = "2026-01-01T00:00:00Z";
  const pricingModes: ReadonlyArray<{
    name: string;
    pricing: Readonly<Record<string, ModelPricing>>;
  }> = [
    {
      name: "input/output pricing",
      pricing: { "a/m": { inputPer1k: 2, outputPer1k: 3 } },
    },
    {
      name: "total pricing",
      pricing: { "a/m": { totalPer1k: 4 } },
    },
  ];
  const record = (tokens: Partial<UsageRecord>): UsageRecord => ({
    providerId: "a",
    modelId: "m",
    timestamp,
    ...tokens,
  });

  for (const mode of pricingModes) {
    it(`${mode.name} rejects totals greater or less than input plus output`, () => {
      for (const totalTokens of [2_000, 1_000]) {
        const records = [record({ inputTokens: 1_000, outputTokens: 500, totalTokens })];
        const summary = summarizeUsage(records, mode.pricing)[0];
        const budget = checkBudget(records, { maxEstimatedCost: 100 }, mode.pricing);

        assert.notStrictEqual(summary?.costStatus, "complete", `totalTokens=${totalTokens}`);
        assert.strictEqual(budget.exceeded, true, `totalTokens=${totalTokens}`);
        assert.ok(budget.reasons.includes("estimatedCost:incomplete"), `totalTokens=${totalTokens}`);
      }
    });

    it(`${mode.name} accepts totals equal to input plus output`, () => {
      const records = [record({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 })];
      assert.strictEqual(summarizeUsage(records, mode.pricing)[0]?.costStatus, "complete");
      assert.strictEqual(checkBudget(records, { maxEstimatedCost: 100 }, mode.pricing).exceeded, false);
    });

    it(`${mode.name} accepts a missing total when both split counters are present`, () => {
      const records = [record({ inputTokens: 1_000, outputTokens: 500 })];
      const summary = summarizeUsage(records, mode.pricing)[0];
      const budget = checkBudget(records, { maxEstimatedCost: 100 }, mode.pricing);

      assert.strictEqual(summary?.totalTokens, 1_500);
      assert.strictEqual(summary?.costStatus, "complete");
      assert.strictEqual(budget.exceeded, false);
    });

    it(`${mode.name} does not infer a missing split counter as zero`, () => {
      for (const tokens of [
        { outputTokens: 500, totalTokens: 500 },
        { inputTokens: 1_000, totalTokens: 1_000 },
      ]) {
        const records = [record(tokens)];
        const summary = summarizeUsage(records, mode.pricing)[0];
        const budget = checkBudget(records, { maxEstimatedCost: 100 }, mode.pricing);

        assert.notStrictEqual(summary?.costStatus, "complete");
        assert.strictEqual(budget.exceeded, true);
        assert.ok(budget.reasons.includes("estimatedCost:incomplete"));
      }
    });

    it(`${mode.name} does not let a consistent record mask an inconsistent one`, () => {
      const records = [
        record({ inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 }),
        record({ inputTokens: 1_000, outputTokens: 500, totalTokens: 2_000 }),
      ];
      assert.strictEqual(summarizeUsage(records, mode.pricing)[0]?.costStatus, "partial");
      const budget = checkBudget(records, { maxEstimatedCost: 100 }, mode.pricing);
      assert.strictEqual(budget.exceeded, true);
      assert.ok(budget.reasons.includes("estimatedCost:incomplete"));
    });
  }
});
