import { ValidationError, type MetricLabels, type MetricsRecorder } from "@nexus/contracts";

export interface CounterSnapshot {
  name: string;
  labels: MetricLabels;
  value: number;
}

export interface GaugeSnapshot {
  name: string;
  labels: MetricLabels;
  value: number;
}

export interface HistogramSnapshot {
  name: string;
  labels: MetricLabels;
  count: number;
  sum: number;
  min: number;
  max: number;
  average: number;
}

export interface MetricsSnapshot {
  counters: CounterSnapshot[];
  gauges: GaugeSnapshot[];
  histograms: HistogramSnapshot[];
}

interface HistogramState {
  count: number;
  sum: number;
  min: number;
  max: number;
}

function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new ValidationError(`Metric "${name}" requires a finite value`, { details: { name, value } });
  }
}

function metricKey(name: string, labels: MetricLabels): string {
  const sorted = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${name}|${JSON.stringify(sorted)}`;
}

/** In-memory metrics registry; swap the recorder for an exporter in later waves. */
export class MetricsRegistry implements MetricsRecorder {
  private readonly counters = new Map<string, CounterSnapshot>();
  private readonly gauges = new Map<string, GaugeSnapshot>();
  private readonly histograms = new Map<string, HistogramSnapshot>();

  increment(name: string, value = 1, labels: MetricLabels = {}): void {
    assertFinite(name, value);
    const key = metricKey(name, labels);
    const current = this.counters.get(key);
    if (current === undefined) {
      this.counters.set(key, { name, labels: { ...labels }, value });
    } else {
      current.value += value;
    }
  }

  gauge(name: string, value: number, labels: MetricLabels = {}): void {
    assertFinite(name, value);
    this.gauges.set(metricKey(name, labels), { name, labels: { ...labels }, value });
  }

  observe(name: string, value: number, labels: MetricLabels = {}): void {
    assertFinite(name, value);
    const key = metricKey(name, labels);
    const state: HistogramState | undefined = this.histogramStates().get(key);
    if (state === undefined) {
      this.histogramStates().set(key, { count: 1, sum: value, min: value, max: value });
      this.histograms.set(key, {
        name,
        labels: { ...labels },
        count: 1,
        sum: value,
        min: value,
        max: value,
        average: value,
      });
      return;
    }
    state.count += 1;
    state.sum += value;
    state.min = Math.min(state.min, value);
    state.max = Math.max(state.max, value);
    this.histograms.set(key, {
      name,
      labels: { ...labels },
      count: state.count,
      sum: state.sum,
      min: state.min,
      max: state.max,
      average: state.sum / state.count,
    });
  }

  time<T>(name: string, work: () => T, labels: MetricLabels = {}): T {
    const startedAt = performance.now();
    try {
      return work();
    } finally {
      this.observe(name, performance.now() - startedAt, labels);
    }
  }

  async timeAsync<T>(name: string, work: () => Promise<T>, labels: MetricLabels = {}): Promise<T> {
    const startedAt = performance.now();
    try {
      return await work();
    } finally {
      this.observe(name, performance.now() - startedAt, labels);
    }
  }

  snapshot(): MetricsSnapshot {
    return {
      counters: [...this.counters.values()].map((entry) => ({ ...entry, labels: { ...entry.labels } })),
      gauges: [...this.gauges.values()].map((entry) => ({ ...entry, labels: { ...entry.labels } })),
      histograms: [...this.histograms.values()].map((entry) => ({ ...entry, labels: { ...entry.labels } })),
    };
  }

  reset(): void {
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
    this.histogramStatesMap.clear();
  }

  private histogramStatesMap = new Map<string, HistogramState>();

  private histogramStates(): Map<string, HistogramState> {
    return this.histogramStatesMap;
  }
}
