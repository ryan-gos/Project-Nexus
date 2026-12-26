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
  type Logger,
  type LogLevel,
  type MetricLabels,
  type MetricsRecorder,
} from "@nexus/contracts";
import {
  DEFAULT_OBSERVABILITY_PREFIXES,
  DEFAULT_OBSERVABILITY_REDACT_KEYS,
  EventBus,
  NexusKernel,
  OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH,
  ObservabilityBridge,
  createKernelObservabilityBridge,
  createObservabilityBridge,
} from "@nexus/core";

const STARTED_AT = "2026-01-01T00:00:00.000Z";

interface RecordedLog {
  level: LogLevel;
  message: string;
  fields?: LogFields;
}

class RecordingLogger implements Logger {
  readonly level: LogLevel = "info";
  readonly records: RecordedLog[] = [];

  child(): Logger {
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
  counterCalls(name: string): MetricCall[] {
    return this.increments.filter((call) => call.name === name);
  }
  observationCalls(name: string): MetricCall[] {
    return this.observes.filter((call) => call.name === name);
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
  busDiagnostics: RecordingDiagnostics;
  dispose: () => void;
}

function harness(options: { redact?: readonly string[]; prefixes?: readonly string[] } = {}): Harness {
  const busDiagnostics = new RecordingDiagnostics();
  const bus = new EventBus({ diagnostics: busDiagnostics });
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
  return { bus, logger, metrics, diagnostics, busDiagnostics, dispose };
}

function providerStarted(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: "p-one",
    modelId: "m-one",
    requestId: "req-start",
    method: "invoke",
    startedAt: STARTED_AT,
    ...overrides,
  };
}

function providerCompleted(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function providerFailed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function agentStarted(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId: "run-1", agentId: "agent.echo", startedAt: STARTED_AT, ...overrides };
}

function agentSucceeded(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: "run-1",
    agentId: "agent.echo",
    startedAt: STARTED_AT,
    durationMs: 4,
    outcome: "succeeded",
    correlationId: "corr-agent",
    ...overrides,
  };
}

function agentFailed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

function agentCancelled(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: "run-cancel",
    agentId: "agent.echo",
    startedAt: STARTED_AT,
    durationMs: 2,
    outcome: "cancelled",
    ...overrides,
  };
}

function parseSummary(fields: LogFields | undefined): Record<string, unknown> {
  assert.ok(fields !== undefined, "expected log fields");
  const summary = fields.payloadSummary;
  assert.equal(typeof summary, "string");
  return JSON.parse(summary as string) as Record<string, unknown>;
}

describe("Wave 03 observability bridge: defaults and lifecycle", () => {
  it("exports the documented default constants", () => {
    assert.deepEqual([...DEFAULT_OBSERVABILITY_PREFIXES], [
      "nexus.provider.",
      "nexus.agent.",
      "nexus.session.",
    ]);
    assert.deepEqual([...DEFAULT_OBSERVABILITY_REDACT_KEYS], [
      "prompt",
      "text",
      "content",
      "output",
      "apiKey",
      "authorization",
    ]);
    assert.equal(OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH, 256);
  });

  it("attaches, is idempotent, disposes, stays silent after dispose and re-attaches", async () => {
    const busDiagnostics = new RecordingDiagnostics();
    const bus = new EventBus({ diagnostics: busDiagnostics });
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });

    assert.deepEqual(bridge.events(), [], "detached bridge has no subscriptions");
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, 0, "events before attach are ignored");
    assert.equal(metrics.increments.length, 0);

    const dispose = bridge.attach();
    assert.deepEqual([...bridge.events()].sort(), [
      "nexus.agent.**",
      "nexus.provider.**",
      "nexus.session.**",
    ]);
    assert.equal(bus.listenerCount(), 3);

    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, 1);
    assert.equal(metrics.counterCalls("nexus.provider.requests").length, 1);

    const second = bridge.attach();
    assert.equal(second, dispose, "attach is idempotent");
    assert.equal(bus.listenerCount(), 3, "no duplicate subscriptions");
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, 2, "single delivery per event");

    dispose();
    assert.deepEqual(bridge.events(), []);
    assert.equal(bus.listenerCount(), 0);
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, 2, "no records after dispose");
    assert.equal(metrics.counterCalls("nexus.provider.requests").length, 2);

    dispose();
    assert.equal(bus.listenerCount(), 0, "double dispose is safe");

    const disposeAgain = bridge.attach();
    assert.equal(bus.listenerCount(), 3, "re-attach subscribes again");
    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, 3);
    disposeAgain();
    assert.equal(bus.listenerCount(), 0);
    assert.equal(busDiagnostics.entries.length, 0, "no handler ever threw");
  });

  it("only subscribes to configured prefixes and validates subscriber options", async () => {
    const scoped = harness({ prefixes: ["nexus.provider."] });
    assert.equal(scoped.bus.listenerCount(), 1);

    await scoped.bus.emit(AgentEventTypes.RunSucceeded, agentSucceeded());
    assert.equal(scoped.logger.records.length, 0, "agent events are not subscribed");
    await scoped.bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(scoped.logger.records.length, 1);
    scoped.dispose();

    const publisherOnly = {
      emit: async () => {
        throw new Error("unused");
      },
    } as unknown as EventPublisher;
    assert.throws(
      () => createObservabilityBridge({ events: publisherOnly }),
      (error: unknown) =>
        error instanceof ValidationError &&
        error.code === "NEXUS_VALIDATION" &&
        error.details?.option === "events",
    );
  });
});

describe("Wave 03 observability bridge: event mapping", () => {
  it("maps provider request events to counters, durations, logs and failure diagnostics", async () => {
    const { bus, logger, metrics, diagnostics, busDiagnostics, dispose } = harness();

    await bus.emit(ProviderEventTypes.RequestStarted, providerStarted());
    assert.equal(logger.records.length, 1);
    assert.equal(logger.latest().level, "info");
    assert.equal(logger.latest().message, "runtime event");
    assert.equal(logger.latest().fields?.eventType, ProviderEventTypes.RequestStarted);
    assert.equal(metrics.increments.length, 0, "started does not increment counters");
    assert.equal(diagnostics.entries.length, 0);

    await bus.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    const requests = metrics.counterCalls("nexus.provider.requests");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.value, 1);
    assert.deepEqual(requests[0]?.labels, {
      providerId: "p-one",
      modelId: "m-one",
      outcome: "success",
    });
    const durations = metrics.observationCalls("nexus.provider.request.duration");
    assert.equal(durations.length, 1);
    assert.equal(durations[0]?.value, 12.5);
    assert.deepEqual(durations[0]?.labels, {
      providerId: "p-one",
      modelId: "m-one",
      outcome: "success",
    });
    const completedLog = logger.latest().fields;
    assert.equal(completedLog?.correlationId, "corr-provider");
    assert.equal(completedLog?.providerRequestId, "req-1");
    assert.equal(completedLog?.causationId, undefined);
    assert.equal(completedLog?.source, "nexus.core");
    assert.ok(typeof completedLog?.payloadSummary === "string");

    const failedEvent = await bus.emit(ProviderEventTypes.RequestFailed, providerFailed(), {
      causationId: "cause-fail",
    });
    const failedRequests = metrics.counterCalls("nexus.provider.requests");
    assert.equal(failedRequests.length, 2);
    assert.equal(failedRequests[1]?.labels?.outcome, "error");
    const failedDurations = metrics.observationCalls("nexus.provider.request.duration");
    assert.equal(failedDurations.length, 2);
    assert.equal(failedDurations[1]?.value, 9);

    assert.equal(diagnostics.entries.length, 1);
    const entry = diagnostics.entries[0] as DiagnosticEntryInput;
    assert.equal(entry.severity, "error");
    assert.equal(entry.code, "NEXUS_PROVIDER");
    assert.equal(entry.message, "provider boom");
    assert.equal(entry.moduleId, "nexus.observability");
    assert.equal(entry.error?.code, "NEXUS_PROVIDER");
    assert.equal(entry.error?.message, "provider boom");
    assert.equal(entry.context?.eventType, ProviderEventTypes.RequestFailed);
    assert.equal(entry.context?.eventId, failedEvent.id);
    assert.equal(entry.context?.source, failedEvent.source);
    assert.equal(entry.context?.correlationId, "corr-provider-fail");
    assert.equal(entry.context?.causationId, "cause-fail");
    assert.equal(entry.context?.providerRequestId, "req-fail");
    assert.equal(entry.context?.category, "provider-failed");
    assert.equal(busDiagnostics.entries.length, 0);
    dispose();
  });

  it("maps agent run lifecycle events to status counters and failure diagnostics", async () => {
    const { bus, logger, metrics, diagnostics, dispose } = harness();

    await bus.emit(AgentEventTypes.RunStarted, agentStarted());
    assert.equal(metrics.increments.length, 0);
    await bus.emit(AgentEventTypes.RunSucceeded, agentSucceeded());
    await bus.emit(AgentEventTypes.RunFailed, agentFailed(), { causationId: "cause-agent" });
    await bus.emit(AgentEventTypes.RunCancelled, agentCancelled());

    const runs = metrics.counterCalls("nexus.agent.runs");
    assert.deepEqual(
      runs.map((call) => call.labels?.status),
      ["succeeded", "failed", "cancelled"],
    );
    assert.ok(runs.every((call) => call.value === 1));

    assert.equal(logger.records.length, 4);
    assert.equal(diagnostics.entries.length, 1, "only failures produce diagnostics");
    const entry = diagnostics.entries[0] as DiagnosticEntryInput;
    assert.equal(entry.severity, "error");
    assert.equal(entry.code, "NEXUS_AGENT");
    assert.equal(entry.message, "agent boom");
    assert.equal(entry.moduleId, "nexus.observability");
    assert.equal(entry.context?.agentRunId, "run-fail");
    assert.equal(entry.context?.correlationId, "corr-agent-fail");
    assert.equal(entry.context?.causationId, "cause-agent");
    assert.equal(entry.context?.category, "agent-failed");
    dispose();
  });

  it("maps session events to session-scoped counters and logs created/archived", async () => {
    const { bus, logger, metrics, diagnostics, dispose } = harness();

    await bus.emit(SessionEventTypes.Created, { sessionId: "s-1", title: "One" });
    await bus.emit(SessionEventTypes.Archived, { sessionId: "s-1" });
    assert.equal(metrics.increments.length, 0);

    await bus.emit(SessionEventTypes.MessageAppended, { sessionId: "s-1", role: "user" });
    await bus.emit(SessionEventTypes.CheckpointSaved, { sessionId: "s-1", sequence: 2 });
    await bus.emit(SessionEventTypes.Resumed, { sessionId: "s-1", checkpointId: "cp-1" });

    assert.deepEqual(
      metrics.increments.map((call) => call.name),
      ["nexus.session.messages", "nexus.session.checkpoints", "nexus.session.resumed"],
    );
    for (const call of metrics.increments) {
      assert.equal(call.value, 1);
      assert.deepEqual(call.labels, { sessionId: "s-1" });
    }
    assert.equal(logger.records.length, 5);
    assert.equal(diagnostics.entries.length, 0, "session lifecycle events are not failures");

    await bus.emit(SessionEventTypes.MessageAppended, { role: "user" });
    const last = metrics.increments.at(-1);
    assert.equal(last?.name, "nexus.session.messages");
    assert.deepEqual(last?.labels, {});
    dispose();
  });

  it("records diagnostics for failures with envelope correlation and event metadata", async () => {
    const { bus, diagnostics, dispose } = harness();
    const event = await bus.emit(
      ProviderEventTypes.RequestFailed,
      providerFailed({ correlationId: undefined, runId: "run-env", requestId: "req-env" }),
      { correlationId: "envelope-corr", causationId: "envelope-cause" },
    );
    assert.equal(diagnostics.entries.length, 1);
    const entry = diagnostics.entries[0] as DiagnosticEntryInput;
    assert.equal(entry.context?.eventId, event.id);
    assert.equal(entry.context?.eventType, ProviderEventTypes.RequestFailed);
    assert.equal(entry.context?.source, event.source);
    assert.equal(entry.context?.correlationId, "run-env");
    assert.equal(entry.context?.causationId, "envelope-cause");
    assert.equal(entry.context?.agentRunId, "run-env");
    assert.equal(entry.context?.providerRequestId, "req-env");
    dispose();
  });
});

describe("Wave 03 observability bridge: correlation precedence", () => {
  async function fieldsFor(
    payload: Record<string, unknown>,
    options: { correlationId?: string; causationId?: string } = {},
  ): Promise<LogFields> {
    const { bus, logger, dispose } = harness();
    await bus.emit(ProviderEventTypes.RequestStarted, payload, options);
    const fields = logger.latest().fields;
    dispose();
    assert.ok(fields !== undefined);
    return fields;
  }

  it("prefers payload correlationId over payload runId over envelope correlationId", async () => {
    const all = await fieldsFor(
      providerStarted({
        correlationId: "payload-corr",
        runId: "run-1",
        requestId: "req-1",
      }),
      { correlationId: "envelope-corr", causationId: "env-cause" },
    );
    assert.equal(all.correlationId, "payload-corr");
    assert.equal(all.agentRunId, "run-1");
    assert.equal(all.providerRequestId, "req-1");
    assert.equal(all.causationId, "env-cause");

    const runOnly = await fieldsFor(
      providerStarted({ runId: "run-2", requestId: "req-2" }),
      { correlationId: "envelope-corr" },
    );
    assert.equal(runOnly.correlationId, "run-2");
    assert.equal(runOnly.agentRunId, "run-2");

    const runNoEnvelope = await fieldsFor(providerStarted({ runId: "run-3" }));
    assert.equal(runNoEnvelope.correlationId, "run-3");

    const envelopeOnly = await fieldsFor(providerStarted(), { correlationId: "envelope-corr" });
    assert.equal(envelopeOnly.correlationId, "envelope-corr");

    const none = await fieldsFor(providerStarted({ requestId: undefined }));
    assert.equal(none.correlationId, undefined);
    assert.equal(none.agentRunId, undefined);
    assert.equal(none.providerRequestId, undefined);
  });

  it("uses payload causationId only as a fallback for envelope causationId", async () => {
    const fallback = await fieldsFor(providerStarted({ causationId: "payload-cause" }));
    assert.equal(fallback.causationId, "payload-cause");
    const envelopeWins = await fieldsFor(providerStarted({ causationId: "payload-cause" }), {
      causationId: "envelope-cause",
    });
    assert.equal(envelopeWins.causationId, "envelope-cause");
  });

  it("repeats the resolved correlation and linkage fields in diagnostics", async () => {
    const { bus, diagnostics, dispose } = harness();
    await bus.emit(
      AgentEventTypes.RunFailed,
      agentFailed({
        correlationId: "payload-corr",
        runId: "run-diag",
      }),
      { correlationId: "env-corr", causationId: "env-cause" },
    );
    const entry = diagnostics.entries[0] as DiagnosticEntryInput;
    assert.equal(entry.context?.correlationId, "payload-corr");
    assert.equal(entry.context?.agentRunId, "run-diag");
    assert.equal(entry.context?.causationId, "env-cause");
    dispose();
  });
});

describe("Wave 03 observability bridge: redaction and bounded summary", () => {
  it("redacts prompt/text/content/output/apiKey/authorization recursively and bounds the summary", async () => {
    const { bus, logger, dispose } = harness();

    // Group A: directly named redact keys (and authorization).
    const secretsA = [
      "PROMPT_SECRET",
      "TEXT_SECRET",
      "CONTENT_SECRET",
      "OUTPUT_SECRET",
      "APIKEY_SECRET",
      "AUTH_SECRET",
    ];
    await bus.emit(ProviderEventTypes.RequestCompleted, {
      prompt: "PROMPT_SECRET",
      text: "TEXT_SECRET",
      content: "CONTENT_SECRET",
      output: "OUTPUT_SECRET",
      apiKey: "APIKEY_SECRET",
      authorization: "AUTH_SECRET",
    });
    const fieldsA = logger.latest().fields;
    assert.ok(fieldsA !== undefined);
    assert.ok(
      (fieldsA.payloadSummary as string).length <= OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH,
    );
    const summaryA = parseSummary(fieldsA);
    for (const key of ["prompt", "text", "content", "output", "apiKey", "authorization"]) {
      assert.equal(summaryA[key], "[REDACTED]", key + " must be redacted");
    }
    const serializedA = JSON.stringify(fieldsA);
    for (const secret of secretsA) {
      assert.equal(serializedA.includes(secret), false, "raw secret leaked: " + secret);
    }

    // Group B: case/separator-insensitive keys plus recursive nested/array values and a safe key.
    const secretsB = [
      "DASH_SECRET",
      "UPPER_SECRET",
      "NESTED_CONTENT_SECRET",
      "ARRAY_TEXT_SECRET",
    ];
    await bus.emit(ProviderEventTypes.RequestCompleted, {
      "api-key": "DASH_SECRET",
      API_KEY: "UPPER_SECRET",
      nested: { content: "NESTED_CONTENT_SECRET", safe: "visible" },
      list: [{ text: "ARRAY_TEXT_SECRET" }, "plain"],
      prompt_like: "not-redacted-key",
    });
    const fieldsB = logger.latest().fields;
    assert.ok(fieldsB !== undefined);
    assert.ok(
      (fieldsB.payloadSummary as string).length <= OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH,
    );
    const summaryB = parseSummary(fieldsB);
    assert.equal(summaryB["api-key"], "[REDACTED]");
    assert.equal(summaryB.API_KEY, "[REDACTED]");
    const nested = summaryB.nested as Record<string, unknown>;
    assert.equal(nested.content, "[REDACTED]");
    assert.equal(nested.safe, "visible");
    const list = summaryB.list as unknown[];
    assert.deepEqual(list[0], { text: "[REDACTED]" });
    assert.equal(list[1], "plain");
    assert.equal(summaryB.prompt_like, "not-redacted-key");
    const serializedB = JSON.stringify(fieldsB);
    for (const secret of secretsB) {
      assert.equal(serializedB.includes(secret), false, "raw secret leaked: " + secret);
    }
    dispose();
  });

  it("truncates very long payload summaries to the 256 character bound", async () => {
    const { bus, logger, dispose } = harness();
    await bus.emit(
      ProviderEventTypes.RequestCompleted,
      providerCompleted({ note: "z".repeat(1000) }),
    );
    const summaryText = logger.latest().fields?.payloadSummary;
    assert.equal(typeof summaryText, "string");
    assert.equal((summaryText as string).length, OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH);
    assert.ok((summaryText as string).endsWith("..."));
    dispose();
  });

  it("redacts a top-level string payload entirely", async () => {
    const { bus, logger, dispose } = harness();
    await bus.emit(ProviderEventTypes.RequestStarted, "TOP_LEVEL_SECRET");
    const fields = logger.latest().fields;
    assert.equal(fields?.payloadSummary, "[REDACTED]");
    assert.equal(JSON.stringify(fields).includes("TOP_LEVEL_SECRET"), false);
    dispose();
  });

  it("keeps raw payload content out of diagnostic contexts and errors", async () => {
    const { bus, diagnostics, dispose } = harness();
    await bus.emit(
      ProviderEventTypes.RequestFailed,
      providerFailed({
        prompt: "DIAG_PROMPT_SECRET",
        content: "DIAG_CONTENT_SECRET",
        output: "DIAG_OUTPUT_SECRET",
        text: "DIAG_TEXT_SECRET",
      }),
    );
    assert.equal(diagnostics.entries.length, 1);
    const serialized = JSON.stringify(diagnostics.entries[0]);
    for (const secret of [
      "DIAG_PROMPT_SECRET",
      "DIAG_CONTENT_SECRET",
      "DIAG_OUTPUT_SECRET",
      "DIAG_TEXT_SECRET",
    ]) {
      assert.equal(serialized.includes(secret), false, "raw content leaked into diagnostics: " + secret);
    }
    const entry = diagnostics.entries[0] as DiagnosticEntryInput;
    assert.equal(entry.context?.payloadSummary, undefined);
    // The diagnostic carries the error message plus context metadata only.
    assert.equal(entry.message, "provider boom");
    assert.equal(entry.context?.correlationId, "corr-provider-fail");
    dispose();
  });

  it("honours a custom redact key list", async () => {
    const { bus, logger, dispose } = harness({ redact: ["secretField"] });
    await bus.emit(
      ProviderEventTypes.RequestCompleted,
      providerCompleted({ secretField: "CUSTOM_SECRET", prompt: "VISIBLE_PROMPT" }),
    );
    const summary = parseSummary(logger.latest().fields);
    assert.equal(summary.secretField, "[REDACTED]");
    assert.equal(summary.prompt, "VISIBLE_PROMPT");
    dispose();
  });
});

describe("Wave 03 observability bridge: fault isolation", () => {
  it("isolates a throwing logger while metrics and diagnostics still record", async () => {
    const busDiagnostics = new RecordingDiagnostics();
    const bus = new EventBus({ diagnostics: busDiagnostics });
    const logger = new ThrowingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await bus.emit(ProviderEventTypes.RequestFailed, providerFailed());
    assert.equal(logger.calls, 1);
    assert.equal(metrics.counterCalls("nexus.provider.requests").length, 1);
    assert.equal(metrics.observationCalls("nexus.provider.request.duration").length, 1);
    assert.equal(diagnostics.entries.length, 1);
    const sinkError = metrics.counterCalls("nexus.observability.sink_errors");
    assert.equal(sinkError.length, 1);
    assert.deepEqual(sinkError[0]?.labels, { sink: "logger" });
    assert.equal(busDiagnostics.entries.length, 0, "the bridge never throws into the event bus");
    dispose();
  });

  it("isolates a throwing diagnostics sink while logs and metrics still record", async () => {
    const busDiagnostics = new RecordingDiagnostics();
    const bus = new EventBus({ diagnostics: busDiagnostics });
    const logger = new RecordingLogger();
    const metrics = new RecordingMetrics();
    const diagnostics = new ThrowingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await bus.emit(ProviderEventTypes.RequestFailed, providerFailed());
    assert.equal(diagnostics.attempts, 1);
    assert.equal(logger.records.length, 1);
    assert.equal(metrics.counterCalls("nexus.provider.requests").length, 1);
    const sinkError = metrics.counterCalls("nexus.observability.sink_errors");
    assert.equal(sinkError.length, 1);
    assert.deepEqual(sinkError[0]?.labels, { sink: "diagnostics" });
    assert.equal(busDiagnostics.entries.length, 0);
    dispose();
  });

  it("isolates a throwing metrics sink without recursion and keeps other sinks working", async () => {
    const busDiagnostics = new RecordingDiagnostics();
    const bus = new EventBus({ diagnostics: busDiagnostics });
    const logger = new RecordingLogger();
    const metrics = new ThrowingMetrics();
    const diagnostics = new RecordingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await bus.emit(ProviderEventTypes.RequestFailed, providerFailed());
    assert.equal(logger.records.length, 1);
    assert.equal(diagnostics.entries.length, 1);
    assert.ok(metrics.attempts > 0);
    assert.ok(metrics.attempts <= 8, "recursive sink error accounting is bounded");
    const firstAttempts = metrics.attempts;

    await bus.emit(ProviderEventTypes.RequestFailed, providerFailed());
    assert.equal(logger.records.length, 2);
    assert.equal(diagnostics.entries.length, 2);
    assert.ok(metrics.attempts > firstAttempts);
    assert.equal(busDiagnostics.entries.length, 0);
    dispose();
  });

  it("does not propagate when every sink throws, and later events still deliver", async () => {
    const busDiagnostics = new RecordingDiagnostics();
    const bus = new EventBus({ diagnostics: busDiagnostics });
    const logger = new ThrowingLogger();
    const metrics = new ThrowingMetrics();
    const diagnostics = new ThrowingDiagnostics();
    const bridge = createObservabilityBridge({ events: bus, logger, metrics, diagnostics });
    const dispose = bridge.attach();

    await bus.emit(ProviderEventTypes.RequestFailed, providerFailed());
    await bus.emit(ProviderEventTypes.RequestFailed, providerFailed());
    assert.equal(logger.calls, 2);
    assert.equal(diagnostics.attempts, 2);
    assert.ok(metrics.attempts > 0);
    assert.equal(bus.listenerCount(), 3, "subscriptions survive sink failures");
    assert.equal(busDiagnostics.entries.length, 0, "no handler exception reached the EventBus");
    dispose();
  });
});

describe("Wave 03 observability bridge: kernel convenience helper", () => {
  it("attaches to a real kernel's events, metrics, diagnostics and logger", async () => {
    const logger = new RecordingLogger();
    const kernel = new NexusKernel({ logger, configOptions: { env: {} } });
    const bridge = createKernelObservabilityBridge(kernel);
    assert.ok(bridge instanceof ObservabilityBridge);
    const stop = bridge.attach();
    assert.equal(kernel.events.listenerCount(), 3);

    const baselineLogs = logger.records.length;
    await kernel.events.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, baselineLogs + 1);
    assert.equal(logger.latest().fields?.eventType, ProviderEventTypes.RequestCompleted);
    assert.equal(logger.latest().fields?.correlationId, "corr-provider");

    const counters = kernel.metrics
      .snapshot()
      .counters.filter((counter) => counter.name === "nexus.provider.requests");
    assert.equal(counters.length, 1);
    assert.equal(counters[0]?.value, 1);
    const histograms = kernel.metrics
      .snapshot()
      .histograms.filter((histogram) => histogram.name === "nexus.provider.request.duration");
    assert.equal(histograms.length, 1);
    assert.equal(histograms[0]?.count, 1);

    await kernel.events.emit(ProviderEventTypes.RequestFailed, providerFailed());
    const observabilityDiagnostics = kernel.diagnostics
      .list()
      .filter((entry) => entry.moduleId === "nexus.observability");
    assert.equal(observabilityDiagnostics.length, 1);
    assert.equal(observabilityDiagnostics[0]?.code, "NEXUS_PROVIDER");
    assert.equal(observabilityDiagnostics[0]?.context?.correlationId, "corr-provider-fail");

    stop();
    stop();
    assert.equal(kernel.events.listenerCount(), 0);
    const afterDisposeLogs = logger.records.length;
    await kernel.events.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, afterDisposeLogs);
  });

  it("forwards prefix/redact options and validates the kernel argument", async () => {
    const logger = new RecordingLogger();
    const kernel = new NexusKernel({ logger, configOptions: { env: {} } });
    const bridge = createKernelObservabilityBridge(kernel, { prefixes: ["nexus.agent."] });
    const stop = bridge.attach();
    assert.deepEqual(bridge.events(), ["nexus.agent.**"]);
    assert.equal(kernel.events.listenerCount(), 1);

    const baselineLogs = logger.records.length;
    await kernel.events.emit(ProviderEventTypes.RequestCompleted, providerCompleted());
    assert.equal(logger.records.length, baselineLogs, "provider events are out of scope");
    await kernel.events.emit(AgentEventTypes.RunSucceeded, agentSucceeded());
    assert.equal(logger.records.length, baselineLogs + 1);
    stop();

    assert.throws(
      () => createKernelObservabilityBridge(null as unknown as NexusKernel),
      (error: unknown) => error instanceof ValidationError,
    );
    assert.throws(
      () =>
        createKernelObservabilityBridge(kernel, null as unknown as { prefixes?: readonly string[] }),
      (error: unknown) => error instanceof ValidationError,
    );
  });
});
