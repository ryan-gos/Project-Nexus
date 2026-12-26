import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, ValidationError } from "@nexus/contracts";
import { DiagnosticCollector, MetricsRegistry } from "@nexus/infrastructure";

describe("DiagnosticCollector", () => {
  it("records, captures and trims diagnostics", () => {
    const collector = new DiagnosticCollector({ limit: 3 });
    const entry = collector.record({ severity: "info", code: "TEST_INFO", message: "hello" });
    assert.equal(entry.code, "TEST_INFO");
    assert.ok(entry.id.length > 0);
    assert.equal(Number.isNaN(Date.parse(entry.timestamp)), false);

    const captured = collector.capture(new ConfigError("bad config", { details: { key: "x" } }), { moduleId: "core.config" });
    assert.equal(captured.severity, "error");
    assert.equal(captured.code, "NEXUS_CONFIG");
    assert.equal(captured.moduleId, "core.config");
    assert.equal(captured.error?.code, "NEXUS_CONFIG");
    assert.deepEqual(captured.context, { key: "x" });

    const capturedRaw = collector.capture("plain");
    assert.equal(capturedRaw.code, "NEXUS_UNKNOWN");
    assert.equal(collector.count(), 3);

    collector.record({ severity: "warning", code: "TEST_WARN", message: "trimmed" });
    assert.equal(collector.count(), 3);
    assert.equal(collector.count("warning"), 1);
    assert.equal(collector.list()[0]?.code, "NEXUS_CONFIG");
    assert.equal(collector.recent(1)[0]?.code, "TEST_WARN");
    collector.clear();
    assert.equal(collector.count(), 0);
  });

  it("returns an empty slice for non-positive recent limits", () => {
    const collector = new DiagnosticCollector();
    collector.record({ severity: "info", code: "A", message: "a" });
    collector.record({ severity: "info", code: "B", message: "b" });
    assert.deepEqual(collector.recent(0), []);
    assert.deepEqual(collector.recent(-1), []);
    assert.deepEqual(collector.recent(0.5), []);
    assert.deepEqual(collector.recent(1).map((entry) => entry.code), ["B"]);
  });
});

describe("MetricsRegistry", () => {
  it("aggregates counters, gauges and histograms by labels", () => {
    const metrics = new MetricsRegistry();
    metrics.increment("requests");
    metrics.increment("requests", 2);
    metrics.increment("requests", 1, { method: "GET" });
    metrics.gauge("queue.depth", 4);
    metrics.gauge("queue.depth", 2);
    metrics.observe("latency", 10);
    metrics.observe("latency", 30);

    const snapshot = metrics.snapshot();
    assert.equal(snapshot.counters.length, 2);
    assert.equal(snapshot.counters.find((entry) => Object.keys(entry.labels).length === 0)?.value, 3);
    assert.equal(snapshot.counters.find((entry) => entry.labels.method === "GET")?.value, 1);
    assert.equal(snapshot.gauges[0]?.value, 2);
    assert.deepEqual(snapshot.histograms[0], {
      name: "latency",
      labels: {},
      count: 2,
      sum: 40,
      min: 10,
      max: 30,
      average: 20,
    });

    metrics.reset();
    assert.deepEqual(metrics.snapshot(), { counters: [], gauges: [], histograms: [] });
  });

  it("times synchronous and asynchronous work", async () => {
    const metrics = new MetricsRegistry();
    const syncResult = metrics.time("sync.work", () => 7);
    assert.equal(syncResult, 7);
    const asyncResult = await metrics.timeAsync("async.work", async () => "done");
    assert.equal(asyncResult, "done");
    const histograms = metrics.snapshot().histograms;
    assert.equal(histograms.length, 2);
    assert.equal(histograms.find((entry) => entry.name === "sync.work")?.count, 1);

    assert.throws(() => metrics.time("failing.work", () => {
      throw new Error("expected");
    }), /expected/);
    assert.equal(metrics.snapshot().histograms.find((entry) => entry.name === "failing.work")?.count, 1);
  });

  it("keys histogram series independently of label insertion order", () => {
    const metrics = new MetricsRegistry();
    metrics.observe("latency", 10, { b: "2", a: "1" });
    metrics.observe("latency", 20, { a: "1", b: "2" });
    const histograms = metrics.snapshot().histograms;
    assert.equal(histograms.length, 1);
    assert.equal(histograms[0]?.count, 2);
    assert.equal(histograms[0]?.sum, 30);
    assert.equal(histograms[0]?.min, 10);
    assert.equal(histograms[0]?.max, 20);
    assert.equal(histograms[0]?.average, 15);
    assert.deepEqual(histograms[0]?.labels, { b: "2", a: "1" });
  });

  it("records async timings when work rejects", async () => {
    const metrics = new MetricsRegistry();
    await assert.rejects(
      () =>
        metrics.timeAsync("async.fail", async () => {
          throw new Error("expected async");
        }),
      /expected async/,
    );
    const histogram = metrics.snapshot().histograms.find((entry) => entry.name === "async.fail");
    assert.equal(histogram?.count, 1);
  });

  it("rejects non-finite metric values", () => {
    const metrics = new MetricsRegistry();
    assert.throws(() => metrics.increment("bad", Number.NaN), ValidationError);
    assert.throws(() => metrics.gauge("bad", Number.POSITIVE_INFINITY), ValidationError);
  });
});
