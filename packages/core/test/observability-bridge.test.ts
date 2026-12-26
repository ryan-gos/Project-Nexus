import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentEventTypes,
  ProviderEventTypes,
  SessionEventTypes,
  ValidationError,
  type DiagnosticEntryInput,
  type DiagnosticRecord,
  type DiagnosticSink,
  type EventPublisher,
  type LogFields,
  type LogLevel,
  type Logger,
  type MetricLabels,
  type MetricsRecorder,
} from "@nexus/contracts";
import {
  EventBus,
  NexusKernel,
  createKernelObservabilityBridge,
  createObservabilityBridge,
} from "@nexus/core";

interface RecordedLog {
  level: LogLevel;
  message: string;
  fields?: LogFields;
}

class RecordingLogger implements Logger {
  readonly level: LogLevel = "info";
  readonly records: RecordedLog[] = [];

  child(_bindings: LogFields, _module?: string): Logger {
    return this;
  }

  trace(message: string, fields?: LogFields): void {
    this.records.push({ level: "trace", message, fields });
  }

  debug(message: string, fields?: LogFields): void {
    this.records.push({ level: "debug", message, fields });
  }

  info(message: string, fields?: LogFields): void {
    this.records.push({ level: "info", message, fields });
  }

  warn(message: string, fields?: LogFields): void {
    this.records.push({ level: "warn", message, fields });
  }

  error(message: string, fields?: LogFields): void {
    this.records.push({ level: "error", message, fields });
  }

  fatal(message: string, fields?: LogFields): void {
    this.records.push({ level: "fatal", message, fields });
  }

  latest(): RecordedLog {
    const entry = this.records.at(-1);
    assert.ok(entry !== undefined, "expected a recorded log entry");
    return entry;
  }
}

class SilentLogger implements Logger {
  readonly level: LogLevel = "info";

  child(): Logger {
    return this;
  }

  trace(): void {}
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  fatal(): void {}
}

class ThrowingLogger implements Logger {
  readonly level: LogLevel = "info";
  calls = 0;

  child(): Logger {
    return this;
  }

  trace(): void {}
  debug(): void {}
  info(): void {
    this.calls += 1;
    throw new Error("logger sink boom");
  }
  warn(): void {}
  error(): void {}
  fatal(): void {}
}

interface MetricCall {
  name: string;
  value: number;
  labels?: MetricLabels;
}

class RecordingMetrics implements MetricsRecorder {
  readonly increments: MetricCall[] = [];
  readonly observes: MetricCall[] = [];
  readonly gauges: MetricCall[] = [];

  increment(name: string, value = 1, labels?: MetricLabels): void {
    this.increments.push({ name, value, labels });
  }

  gauge(name: string, value: number, labels?: MetricLabels): void {
    this.gauges.push({ name, value, labels });
  }

  observe(name: string, value: number, labels?: MetricLabels): void {
    this.observes.push({ name, value, labels });
  }

  counter(name: string): MetricCall | undefined {
    return this.increments.find((call) => call.name === name);
  }

  counterCalls(name: string): MetricCall[] {
    return this.increments.filter((call) => call.name === name);
  }

  observation(name: string): MetricCall | undefined {
    return this.observes.find((call) => call.name === name);
  }
}

class ThrowingMetrics implements MetricsRecorder {
  attempts = 0;

  increment(): void {
    this.attempts += 1;
    throw new Error("metrics increment boom");
  }

  gauge(): void {
    this.attempts += 1;
    throw new Error("metrics gauge boom");
  }

  observe(): void {
    this.attempts += 1;
    throw new Error("metrics observe boom");
  }
}

class RecordingDiagnostics implements DiagnosticSink {
  readonly entries: DiagnosticEntryInput[] = [];

  record(entry: DiagnosticEntryInput): DiagnosticRecord {
    this.entries.push(entry);
    return {
      ...entry,
      id: "diag-" + String(this.entries.length),
      timestamp: new Date().toISOString(),
    };
  }
}

class ThrowingDiagnostics implements DiagnosticSink {
  attempts = 0;

  record(): DiagnosticRecord {
    this.attempts += 1;
    throw new Error("diagnostics sink boom");
  }
}

interface Harness {
  bus: EventBus;
  logger: RecordingLogger;
  metrics: RecordingMetrics;
  diagnostics: RecordingDiagnostics;
  dispose: () => void;
}

function harness(options: { redact?: readonly string[]; prefixes?: readonly string[] } = {}): Harness {
  const bus = new EventBus();
  const logger = new RecordingLogger();
  const metrics = new RecordingMetrics();
  const diagnostics = new RecordingDiagnostics();
  const bridge = createObservabilityBridge({
    events: bus,
    logger,
    metrics,
    diagnostics,
    ...(options.redact === undefined ? {} : { redact: options.redact }),
    ...(options.prefixes === undefined ? {} : { prefixes: options.prefixes }),
  });
  const dispose = bridge.attach();
  return { bus, logger, metrics, diagnostics, dispose };
}

const STARTED_AT = "2026-01-01T00:00:00.000Z";

function providerCompletedPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: "p-one",
    modelId: "m-one",
    requestId: "req-1",
    method: "invoke",
    startedAt: STARTED_AT,
    durationMs: 12.5,
    outcome: "success",
    correlationId: "corr-provider",
    ...overrides,
  };
}

function providerFailedPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: "p-one",
    modelId: "m-one",
    requestId: "req-fail",
    method: "invoke",
    startedAt: STARTED_AT,
    durationMs: 9,
    outcome: "error",
    category: "provider-failed",
    correlationId: "corr-provider-fail",
    error: {
      name: "ProviderError",
      code: "NEXUS_PROVIDER",
      message: "provider boom",
      retryable: false,
    },
    ...overrides,
  };
}

function agentFailedPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: "run-fail",
    agentId: "agent.echo",
    startedAt: STARTED_AT,
    durationMs: 4,
    outcome: "failed",
    category: "agent-failed",
    message: "agent boom",
    correlationId: "corr-agent-fail",
    ...overrides,
  };
}

function parseSummary(fields: LogFields | undefined): Record<string, unknown> {
  assert.ok(fields !== undefined, "expected log fields");
  const summary = fields.payloadSummary;
  assert.equal(typeof summary, "string");
  return JSON.parse(summary as string) as Record<string, unknown>;
}

describe("ObservabilityBridge options validation", () => {
  it("rejects a missing or non-subscriber events source", () => {
    assert.throws(
      () => createObservabilityBridge({ events: undefined as unknown as EventPublisher }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.code, "NEXUS_VALIDATION");
        return true;
      },
    );

    const publisherOnly = {
      emit: async () => {
        throw new Error("unused");
      },
    } as unknown as EventPublisher;
    assert.throws(
      () => createObservabilityBridge({ events: publisherOnly }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.details?.option, "events");
        return true;
      },
    );
  });

  it("rejects malformed optional sinks and lists", () => {
    const bus = new EventBus();
    assert.throws(
      () =>
        createObservabilityBridge({
          events: bus,
          metrics: {} as unknown as MetricsRecorder,
        }),
      (error: unknown) => error instanceof ValidationError && error.details?.option === "metrics",
    );
    assert.throws(
      () =>
        createObservabilityBridge({
          events: bus,
          diagnostics: {} as unknown as DiagnosticSink,
        }),
      (error: unknown) => error instanceof ValidationError && error.details?.option === "diagnostics",
    );
    assert.throws(
      () =>
        createObservabilityBridge({
          events: bus,
          logger: {} as unknown as Logger,
        }),
      (error: unknown) => error instanceof ValidationError && error.details?.option === "logger",
    );
    assert.throws(
      () =>
        createObservabilityBridge({
          events: bus,
          prefixes: [""],
        }),
      (error: unknown) => error instanceof ValidationError && error.details?.option === "prefixes",
    );
    assert.throws(
      () =>
        createObservabilityBridge({
          events: bus,
          redact: [""],
        }),
      (error: unknown) => error instanceof ValidationError && error.details?.option === "redact",
    );
  });
});

describe("ObservabilityBridge lifecycle", () => {
  it("ignores events before attach, logs after attach, detaches on dispose and re-attaches", async () => {
    const bus = new EventBus();
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });

    assert.deepEqual(bridge.events(), []);
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload());
    assert.equal(logger.records.length, 0, "events before attach are ignored");
    assert.equal(metrics.increments.length, 0);

    const dispose = bridge.attach();
    assert.deepEqual(bridge.events().sort(), [
      "nexus.agent.**",
      "nexus.provider.**",
      "nexus.session.**",
    ]);
    assert.equal(bus.listenerCount(), 3);

    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload());
    assert.equal(logger.records.length, 1);
    assert.equal(metrics.counter("nexus.provider.requests")?.value, 1);

    // Attaching again does not duplicate subscriptions and returns the same dispose.
    const second = bridge.attach();
    assert.equal(second, dispose);
    assert.equal(bus.listenerCount(), 3);

    dispose();
    assert.deepEqual(bridge.events(), []);
    assert.equal(bus.listenerCount(), 0);

    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload());
    assert.equal(logger.records.length, 1, "dispose detaches listeners");
    assert.equal(metrics.counter("nexus.provider.requests")?.value, 1);

    // Double dispose is safe.
    dispose();
    assert.equal(bus.listenerCount(), 0);

    // Re-attach works.
    const disposeAgain = bridge.attach();
    assert.equal(bus.listenerCount(), 3);
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload());
    assert.equal(logger.records.length, 2);
    assert.equal(metrics.counterCalls("nexus.provider.requests").length, 2);
    disposeAgain();
    assert.equal(bus.listenerCount(), 0);
  });

  it("only subscribes to configured prefixes", async () => {
    const { bus, logger, dispose } = harness({ prefixes: ["nexus.provider."] });
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload());
    await bus.emit(AgentEventTypes.RunSucceeded, {
      runId: "run-1",
      agentId: "agent.echo",
      startedAt: STARTED_AT,
      durationMs: 1,
      outcome: "succeeded",
    });
    assert.equal(logger.records.length, 1);
    assert.equal(logger.latest().fields?.eventType, ProviderEventTypes.RequestCompleted);
    dispose();
  });
});

describe("ObservabilityBridge event mapping", () => {
  it("maps provider completed to a redacted log record, counter and duration histogram", async () => {
    const { bus, logger, metrics, diagnostics, dispose } = harness();
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload(), {
      causationId: "cause-1",
    });

    const record = logger.latest();
    assert.equal(record.level, "info");
    assert.equal(record.message, "runtime event");
    assert.equal(record.fields?.eventType, ProviderEventTypes.RequestCompleted);
    assert.equal(record.fields?.correlationId, "corr-provider");
    assert.equal(record.fields?.causationId, "cause-1");
    assert.equal(record.fields?.source, "nexus.core");
    assert.equal(record.fields?.agentRunId, undefined);
    assert.equal(record.fields?.providerRequestId, "req-1");
    const summary = parseSummary(record.fields);
    assert.equal(summary.providerId, "p-one");
    assert.equal(summary.modelId, "m-one");

    const counter = metrics.counter("nexus.provider.requests");
    assert.ok(counter !== undefined);
    assert.equal(counter.value, 1);
    assert.deepEqual(counter.labels, { providerId: "p-one", modelId: "m-one", outcome: "success" });

    const duration = metrics.observation("nexus.provider.request.duration");
    assert.ok(duration !== undefined);
    assert.equal(duration.value, 12.5);
    assert.deepEqual(duration.labels, { providerId: "p-one", modelId: "m-one", outcome: "success" });

    assert.equal(diagnostics.entries.length, 0, "completed events are not failures");
    dispose();
  });

  it("maps provider failed to error counter, duration and an error diagnostic with correlation", async () => {
    const { bus, logger, metrics, diagnostics, dispose } = harness();
    await bus.emit(ProviderEventTypes.RequestFailed, providerFailedPayload(), {
      causationId: "cause-fail",
    });

    const record = logger.latest();
    assert.equal(record.fields?.eventType, ProviderEventTypes.RequestFailed);
    assert.equal(record.fields?.correlationId, "corr-provider-fail");
    assert.equal(record.fields?.providerRequestId, "req-fail");

    const counter = metrics.counter("nexus.provider.requests");
    assert.ok(counter !== undefined);
    assert.deepEqual(counter.labels, { providerId: "p-one", modelId: "m-one", outcome: "error" });
    assert.equal(metrics.observation("nexus.provider.request.duration")?.value, 9);

    assert.equal(diagnostics.entries.length, 1);
    const entry = diagnostics.entries[0];
    assert.equal(entry.severity, "error");
    assert.equal(entry.code, "NEXUS_PROVIDER");
    assert.equal(entry.message, "provider boom");
    assert.equal(entry.moduleId, "nexus.observability");
    assert.equal(entry.context?.eventType, ProviderEventTypes.RequestFailed);
    assert.equal(entry.context?.correlationId, "corr-provider-fail");
    assert.equal(entry.context?.causationId, "cause-fail");
    assert.equal(entry.context?.providerRequestId, "req-fail");
    assert.equal(entry.context?.category, "provider-failed");
    assert.deepEqual(entry.error, {
      name: "ProviderError",
      code: "NEXUS_PROVIDER",
      message: "provider boom",
      retryable: false,
    });
    dispose();
  });

  it("omits the duration histogram when durationMs is absent", async () => {
    const { bus, metrics, dispose } = harness();
    const payload = providerCompletedPayload();
    delete payload.durationMs;
    await bus.emit(ProviderEventTypes.RequestCompleted, payload);
    assert.ok(metrics.counter("nexus.provider.requests") !== undefined);
    assert.equal(metrics.observation("nexus.provider.request.duration"), undefined);
    dispose();
  });

  it("maps agent succeeded/failed/cancelled to nexus.agent.runs{status} and diagnostics on failure", async () => {
    const { bus, metrics, diagnostics, dispose } = harness();

    await bus.emit(AgentEventTypes.RunSucceeded, {
      runId: "run-ok",
      agentId: "agent.echo",
      startedAt: STARTED_AT,
      durationMs: 2,
      outcome: "succeeded",
      correlationId: "corr-ok",
    });
    assert.equal(diagnostics.entries.length, 0);

    await bus.emit(AgentEventTypes.RunFailed, agentFailedPayload());
    assert.equal(diagnostics.entries.length, 1);
    const failure = diagnostics.entries[0];
    assert.equal(failure.severity, "error");
    assert.equal(failure.code, "NEXUS_AGENT");
    assert.equal(failure.message, "agent boom");
    assert.equal(failure.context?.correlationId, "corr-agent-fail");
    assert.equal(failure.context?.agentRunId, "run-fail");
    assert.equal(failure.context?.category, "agent-failed");
    assert.equal(failure.error, undefined);

    await bus.emit(AgentEventTypes.RunCancelled, {
      runId: "run-cancel",
      agentId: "agent.echo",
      startedAt: STARTED_AT,
      durationMs: 1,
      outcome: "cancelled",
      category: "cancelled",
      message: "stopped",
    });
    assert.equal(diagnostics.entries.length, 1, "cancellation is not recorded as an error diagnostic");

    const statuses = metrics
      .counterCalls("nexus.agent.runs")
      .map((call) => call.labels?.status);
    assert.deepEqual(statuses, ["succeeded", "failed", "cancelled"]);
    dispose();
  });

  it("maps session message/checkpoint/resumed events to session counters", async () => {
    const { bus, metrics, dispose } = harness();

    await bus.emit(SessionEventTypes.MessageAppended, {
      sessionId: "session-1",
      messageId: "message-1",
      role: "user",
      content: "hello",
      sequence: 1,
      runId: "run-msg",
    });
    await bus.emit(SessionEventTypes.CheckpointSaved, {
      sessionId: "session-1",
      checkpointId: "ckpt-1",
      sequence: 1,
      createdAt: STARTED_AT,
    });
    await bus.emit(SessionEventTypes.Resumed, {
      sessionId: "session-1",
      checkpointId: "ckpt-1",
      fromSequence: 0,
      nextSequence: 1,
      messageCount: 1,
    });

    assert.deepEqual(metrics.counter("nexus.session.messages")?.labels, { sessionId: "session-1" });
    assert.equal(metrics.counter("nexus.session.messages")?.value, 1);
    assert.deepEqual(metrics.counter("nexus.session.checkpoints")?.labels, { sessionId: "session-1" });
    assert.equal(metrics.counter("nexus.session.checkpoints")?.value, 1);
    assert.deepEqual(metrics.counter("nexus.session.resumed")?.labels, { sessionId: "session-1" });
    assert.equal(metrics.counter("nexus.session.resumed")?.value, 1);
    dispose();
  });
});

describe("ObservabilityBridge correlation rules", () => {
  it("prefers payload correlationId, then payload runId, then envelope correlationId", async () => {
    const { bus, logger, dispose } = harness();

    await bus.emit(
      AgentEventTypes.RunStarted,
      { runId: "run-payload", agentId: "agent.echo", startedAt: STARTED_AT },
      { correlationId: "corr-envelope" },
    );
    assert.equal(logger.latest().fields?.correlationId, "run-payload");
    assert.equal(logger.latest().fields?.agentRunId, "run-payload");

    await bus.emit(
      AgentEventTypes.RunStarted,
      {
        runId: "run-payload-2",
        agentId: "agent.echo",
        startedAt: STARTED_AT,
        correlationId: "corr-payload",
      },
      { correlationId: "corr-envelope" },
    );
    assert.equal(logger.latest().fields?.correlationId, "corr-payload");

    await bus.emit(
      AgentEventTypes.RunStarted,
      { agentId: "agent.echo", startedAt: STARTED_AT },
      { correlationId: "corr-envelope" },
    );
    assert.equal(logger.latest().fields?.correlationId, "corr-envelope");

    await bus.emit(AgentEventTypes.RunStarted, { agentId: "agent.echo", startedAt: STARTED_AT });
    assert.equal(logger.latest().fields?.correlationId, undefined);
    assert.equal(logger.latest().fields?.causationId, undefined);
    dispose();
  });

  it("surfaces agentRunId and providerRequestId linkage when both exist", async () => {
    const { bus, logger, dispose } = harness();
    await bus.emit(
      ProviderEventTypes.RequestFailed,
      providerFailedPayload({ runId: "run-linked", correlationId: "corr-linked" }),
      { causationId: "cause-linked" },
    );
    const fields = logger.latest().fields;
    assert.equal(fields?.correlationId, "corr-linked");
    assert.equal(fields?.causationId, "cause-linked");
    assert.equal(fields?.agentRunId, "run-linked");
    assert.equal(fields?.providerRequestId, "req-fail");
    dispose();
  });
});

describe("ObservabilityBridge redaction and summary bounds", () => {
  it("redacts default sensitive keys recursively while keeping safe fields", async () => {
    const { bus, logger, dispose } = harness();
    const secrets = {
      prompt: "SECRET-PROMPT",
      text: "SECRET-TEXT",
      content: "SECRET-CONTENT",
      output: "SECRET-OUTPUT",
      apiKey: "SECRET-APIKEY",
      authorization: "SECRET-AUTH",
    };
    await bus.emit(SessionEventTypes.MessageAppended, {
      sessionId: "s",
      messageId: "m",
      role: "u",
      ...secrets,
      nested: { prompt: "SECRET-NESTED-PROMPT", safe: "visible" },
    });

    const fields = logger.latest().fields;
    const summary = fields?.payloadSummary;
    assert.equal(typeof summary, "string");
    const text = summary as string;
    for (const value of Object.values(secrets)) {
      assert.equal(text.includes(value), false, "secret leaked into log fields: " + value);
    }
    assert.equal(text.includes("SECRET-NESTED-PROMPT"), false);

    const parsed = parseSummary(fields);
    for (const key of Object.keys(secrets)) {
      assert.equal(parsed[key], "[REDACTED]", key + " must be redacted");
    }
    assert.deepEqual(parsed.nested, { prompt: "[REDACTED]", safe: "visible" });
    assert.equal(parsed.sessionId, "s");
    dispose();
  });

  it("bounds the payload summary to 256 characters", async () => {
    const { bus, logger, dispose } = harness();
    await bus.emit(SessionEventTypes.MessageAppended, {
      sessionId: "session-big",
      messageId: "message-big",
      role: "user",
      big: "x".repeat(4000),
    });
    const summary = logger.latest().fields?.payloadSummary;
    assert.equal(typeof summary, "string");
    const text = summary as string;
    assert.ok(text.length <= 256, "summary must be bounded, got " + String(text.length));
    assert.ok(text.endsWith("..."));
    dispose();
  });

  it("redacts a raw string payload entirely and honours custom redact keys", async () => {
    const bus = new EventBus();
    const logger = new RecordingLogger();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({
      events: bus,
      logger,
      diagnostics,
      redact: ["customSecret"],
    });
    const dispose = bridge.attach();

    await bus.emit(SessionEventTypes.MessageAppended, "raw prompt text");
    assert.equal(logger.latest().fields?.payloadSummary, "[REDACTED]");

    await bus.emit(SessionEventTypes.MessageAppended, {
      sessionId: "session-custom",
      messageId: "message-custom",
      role: "user",
      customSecret: "HIDE-ME",
      content: "KEEP-VISIBLE",
    });
    const parsed = parseSummary(logger.latest().fields);
    assert.equal(parsed.customSecret, "[REDACTED]");
    assert.equal(parsed.content, "KEEP-VISIBLE");

    await bus.emit(SessionEventTypes.MessageAppended, { apiKey: "CUSTOM-KEY-MODE" });
    const parsedFailure = parseSummary(logger.latest().fields);
    assert.equal(parsedFailure.apiKey, "CUSTOM-KEY-MODE", "default keys are replaced by custom list");
    dispose();
  });
});

describe("ObservabilityBridge fault isolation", () => {
  it("swallows a throwing metrics sink and still calls logger and diagnostics", async () => {
    const bus = new EventBus();
    const logger = new RecordingLogger();
    const diagnostics = new RecordingDiagnostics();
    const metrics = new ThrowingMetrics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await assert.doesNotReject(
      bus.emit(ProviderEventTypes.RequestFailed, providerFailedPayload()),
    );
    assert.equal(logger.records.length, 1);
    assert.equal(diagnostics.entries.length, 1);
    assert.equal(diagnostics.entries[0].severity, "error");
    assert.ok(metrics.attempts >= 2);
    dispose();
  });

  it("swallows a throwing logger and still calls metrics and diagnostics", async () => {
    const bus = new EventBus();
    const logger = new ThrowingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await assert.doesNotReject(
      bus.emit(ProviderEventTypes.RequestFailed, providerFailedPayload()),
    );
    assert.equal(logger.calls, 1);
    assert.ok(metrics.counter("nexus.provider.requests") !== undefined);
    assert.equal(diagnostics.entries.length, 1);
    const sinkError = metrics.counter("nexus.observability.sink_errors");
    assert.ok(sinkError !== undefined);
    assert.deepEqual(sinkError.labels, { sink: "logger" });
    dispose();
  });

  it("swallows a throwing diagnostics sink and still calls logger and metrics", async () => {
    const bus = new EventBus();
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new ThrowingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await assert.doesNotReject(
      bus.emit(ProviderEventTypes.RequestFailed, providerFailedPayload()),
    );
    assert.equal(logger.records.length, 1);
    assert.ok(metrics.counter("nexus.provider.requests") !== undefined);
    assert.equal(diagnostics.attempts, 1);
    assert.deepEqual(metrics.counter("nexus.observability.sink_errors")?.labels, {
      sink: "diagnostics",
    });
    dispose();
  });

  it("guards against recursive sink failure without unbounded retries", async () => {
    const bus = new EventBus();
    const logger = new RecordingLogger();
    const diagnostics = new RecordingDiagnostics();
    const metrics = new ThrowingMetrics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await assert.doesNotReject(
      bus.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload()),
    );
    // One failed request counter + one failed sink_errors increment, then one
    // failed duration observation + one failed sink_errors increment.
    assert.equal(metrics.attempts, 4);
    assert.equal(logger.records.length, 1);
    assert.equal(diagnostics.entries.length, 0);
    dispose();
  });

  it("never throws out of the handler for malformed events", async () => {
    const bus = new EventBus();
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await assert.doesNotReject(bus.emit(SessionEventTypes.MessageAppended, null));
    await assert.doesNotReject(bus.emit(SessionEventTypes.CheckpointSaved, 42));
    assert.equal(logger.records.length, 2);
    dispose();
  });
});

describe("createKernelObservabilityBridge", () => {
  it("wires kernel.events/metrics/diagnostics/logger and leaves the kernel usable after dispose", async () => {
    const silent = new SilentLogger();
    const kernel = new NexusKernel({ logger: silent, configOptions: { env: {} } });
    const bridge = createKernelObservabilityBridge(kernel);
    const dispose = bridge.attach();

    assert.deepEqual(bridge.events().sort(), [
      "nexus.agent.**",
      "nexus.provider.**",
      "nexus.session.**",
    ]);

    await kernel.events.emit(ProviderEventTypes.RequestCompleted, providerCompletedPayload());
    const snapshot = kernel.metrics.snapshot();
    assert.ok(snapshot.counters.some((entry) => entry.name === "nexus.provider.requests"));
    assert.ok(snapshot.histograms.some((entry) => entry.name === "nexus.provider.request.duration"));
    assert.equal(kernel.diagnostics.count(), 0);

    await kernel.events.emit(AgentEventTypes.RunFailed, agentFailedPayload());
    assert.ok(kernel.metrics.snapshot().counters.some((entry) => entry.name === "nexus.agent.runs"));
    const entries = kernel.diagnostics.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.severity, "error");
    assert.equal(entries[0]?.context?.correlationId, "corr-agent-fail");
    assert.equal(entries[0]?.context?.agentRunId, "run-fail");

    const counterBefore = kernel.metrics
      .snapshot()
      .counters.find((entry) => entry.name === "nexus.agent.runs")?.value;

    dispose();
    dispose();
    assert.equal(kernel.events.listenerCount(), 0);

    await kernel.events.emit(AgentEventTypes.RunFailed, agentFailedPayload());
    const counterAfter = kernel.metrics
      .snapshot()
      .counters.find((entry) => entry.name === "nexus.agent.runs")?.value;
    assert.equal(counterAfter, counterBefore, "detached bridge no longer records kernel events");
    assert.equal(kernel.diagnostics.count(), 1);

    await kernel.initialize();
    await kernel.start();
    await kernel.stop();
    assert.equal(kernel.state, "stopped");
  });

  it("forwards prefixes/redact options to the bridge", async () => {
    const silent = new SilentLogger();
    const kernel = new NexusKernel({ logger: silent, configOptions: { env: {} } });
    const bridge = createKernelObservabilityBridge(kernel, {
      prefixes: ["nexus.provider."],
      redact: ["customSecret"],
    });
    const dispose = bridge.attach();
    assert.deepEqual(bridge.events(), ["nexus.provider.**"]);

    await kernel.events.emit(
      ProviderEventTypes.RequestCompleted,
      providerCompletedPayload({ customSecret: "HIDE-ME" }),
    );
    await kernel.events.emit(AgentEventTypes.RunSucceeded, {
      runId: "run-ignored",
      agentId: "agent.echo",
      startedAt: STARTED_AT,
      durationMs: 1,
      outcome: "succeeded",
    });
    const counters = kernel.metrics.snapshot().counters.map((entry) => entry.name);
    assert.ok(counters.includes("nexus.provider.requests"));
    assert.equal(counters.includes("nexus.agent.runs"), false);
    dispose();
  });
});
