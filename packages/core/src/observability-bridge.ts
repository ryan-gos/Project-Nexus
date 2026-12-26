import {
  AgentEventTypes,
  ErrorCodes,
  ProviderEventTypes,
  SessionEventTypes,
  ValidationError,
  type DiagnosticEntryInput,
  type DiagnosticSink,
  type EventHandler,
  type EventPublisher,
  type Logger,
  type LogFields,
  type MetricLabels,
  type MetricsRecorder,
  type NexusEvent,
  type SerializedNexusError,
  type Unsubscribe,
} from "@nexus/contracts";

/** Event-name prefixes the bridge subscribes to by default (expanded to `<prefix>**`). */
export const DEFAULT_OBSERVABILITY_PREFIXES: readonly string[] = [
  "nexus.provider.",
  "nexus.agent.",
  "nexus.session.",
];

/** Payload keys redacted from the bounded payload summary by default (case/separator insensitive). */
export const DEFAULT_OBSERVABILITY_REDACT_KEYS: readonly string[] = [
  "prompt",
  "text",
  "content",
  "output",
  "apiKey",
  "authorization",
];

/** Maximum length of the redacted, serialized payload summary attached to every log record. */
export const OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH = 256;

const REDACTED = "[REDACTED]";

export interface ObservabilityBridgeOptions {
  /**
   * Event source the bridge subscribes to. The bridge requires the EventBus
   * subscriber API `on(pattern, handler): Unsubscribe` (the `EventBus` /
   * `NexusEventBus` shape); `EventPublisher.emit` alone is not enough and is
   * rejected with `ValidationError` (`NEXUS_VALIDATION`).
   */
  events: EventPublisher;
  metrics?: MetricsRecorder;
  diagnostics?: DiagnosticSink;
  logger?: Logger;
  prefixes?: readonly string[];
  redact?: readonly string[];
}

/** Public fields of `NexusKernel` that `createKernelObservabilityBridge` reads. */
export interface KernelObservabilityTarget {
  events: EventPublisher;
  metrics?: MetricsRecorder;
  diagnostics?: DiagnosticSink;
  logger?: Logger;
}

export type KernelObservabilityBridgeOptions = Pick<ObservabilityBridgeOptions, "prefixes" | "redact">;

interface EventSource extends EventPublisher {
  on<T = unknown>(pattern: string, handler: EventHandler<T>): Unsubscribe;
}

interface Subscription {
  pattern: string;
  handler: EventHandler;
  unsubscribe: Unsubscribe;
}

interface SerializedErrorLike extends SerializedNexusError {
  code: SerializedNexusError["code"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function asNonEmptyString(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value : undefined;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (isNonEmptyString(value)) return value;
  }
  return undefined;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

function isSerializedErrorLike(value: unknown): value is SerializedErrorLike {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.message === "string"
  );
}

function validateObservabilityOptions(options: unknown): void {
  if (!isRecord(options)) {
    throw new ValidationError("ObservabilityBridge requires an options object", {
      details: { option: "options" },
    });
  }
  const events = options.events;
  if (!isRecord(events) || typeof (events as { on?: unknown }).on !== "function") {
    throw new ValidationError(
      "ObservabilityBridge events must expose on(pattern, handler) (the EventBus subscriber API)",
      { details: { option: "events" } },
    );
  }
  const metrics = options.metrics;
  if (
    metrics !== undefined &&
    (!isRecord(metrics) ||
      typeof (metrics as { increment?: unknown }).increment !== "function" ||
      typeof (metrics as { observe?: unknown }).observe !== "function")
  ) {
    throw new ValidationError("ObservabilityBridge metrics must implement increment() and observe()", {
      details: { option: "metrics" },
    });
  }
  const diagnostics = options.diagnostics;
  if (
    diagnostics !== undefined &&
    (!isRecord(diagnostics) || typeof (diagnostics as { record?: unknown }).record !== "function")
  ) {
    throw new ValidationError("ObservabilityBridge diagnostics must implement record()", {
      details: { option: "diagnostics" },
    });
  }
  const logger = options.logger;
  if (
    logger !== undefined &&
    (!isRecord(logger) || typeof (logger as { info?: unknown }).info !== "function")
  ) {
    throw new ValidationError("ObservabilityBridge logger must implement info()", {
      details: { option: "logger" },
    });
  }
  const prefixes = options.prefixes;
  if (
    prefixes !== undefined &&
    (!Array.isArray(prefixes) ||
      prefixes.some((prefix) => typeof prefix !== "string" || prefix.trim().length === 0))
  ) {
    throw new ValidationError("ObservabilityBridge prefixes must be an array of non-empty strings", {
      details: { option: "prefixes" },
    });
  }
  const redact = options.redact;
  if (
    redact !== undefined &&
    (!Array.isArray(redact) || redact.some((key) => typeof key !== "string" || key.trim().length === 0))
  ) {
    throw new ValidationError("ObservabilityBridge redact must be an array of non-empty strings", {
      details: { option: "redact" },
    });
  }
}

/** Expands a dot-qualified prefix into an EventBus pattern. */
function prefixToPattern(prefix: string): string {
  if (prefix.endsWith("*")) return prefix;
  return prefix.endsWith(".") ? prefix + "**" : prefix + ".**";
}

function truncateSummary(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, Math.max(0, maxLength - 3)) + "...";
}

function defaultErrorCode(eventType: string): string {
  if (eventType.startsWith("nexus.provider.")) return ErrorCodes.PROVIDER;
  if (eventType.startsWith("nexus.agent.")) return ErrorCodes.AGENT;
  if (eventType.startsWith("nexus.session.")) return ErrorCodes.SESSION;
  return ErrorCodes.UNKNOWN;
}

function sessionLabels(payload: Record<string, unknown>): MetricLabels {
  const sessionId = asNonEmptyString(payload.sessionId);
  return sessionId === undefined ? {} : { sessionId };
}

/**
 * Fan-out bridge from runtime domain events to structured logs, metrics and
 * diagnostics (Wave 03, ADR-029).
 *
 * Subscribes with the EventBus `on(pattern, handler)` API to every configured
 * prefix (default `nexus.provider.**`, `nexus.agent.**`, `nexus.session.**`).
 * Every subscribed event produces one info log record; provider/agent/session
 * events also update counters/timings and failures record a diagnostic entry.
 * Every sink call is individually guarded so a throwing sink can never escape
 * the event handler or prevent the other sinks from running.
 */
export class ObservabilityBridge {
  private readonly source: EventSource;
  private readonly metrics?: MetricsRecorder;
  private readonly diagnostics?: DiagnosticSink;
  private readonly logger?: Logger;
  private readonly patterns: readonly string[];
  private readonly redactKeys: ReadonlySet<string>;
  private readonly subscriptions: Subscription[] = [];
  private attached = false;
  private disposeHandle?: () => void;
  private countingSinkError = false;

  constructor(options: ObservabilityBridgeOptions) {
    validateObservabilityOptions(options);
    this.source = options.events as unknown as EventSource;
    this.metrics = options.metrics;
    this.diagnostics = options.diagnostics;
    this.logger = options.logger;
    const prefixes = options.prefixes ?? DEFAULT_OBSERVABILITY_PREFIXES;
    this.patterns = [...new Set(prefixes.map((prefix) => prefixToPattern(prefix)))];
    const redact = options.redact ?? DEFAULT_OBSERVABILITY_REDACT_KEYS;
    this.redactKeys = new Set(redact.map((key) => normalizeKey(key)));
  }

  /**
   * Subscribes to the configured patterns and returns an idempotent dispose
   * function. Calling `attach()` while already attached returns the existing
   * dispose function without adding duplicate subscriptions.
   */
  attach(): () => void {
    if (this.attached && this.disposeHandle !== undefined) return this.disposeHandle;
    const handler: EventHandler = (event) => {
      this.handleEvent(event);
    };
    for (const pattern of this.patterns) {
      const unsubscribe = this.source.on(pattern, handler);
      this.subscriptions.push({ pattern, handler, unsubscribe });
    }
    this.attached = true;
    const dispose = (): void => {
      this.detach();
    };
    this.disposeHandle = dispose;
    return dispose;
  }

  /** Patterns currently subscribed; empty when the bridge is detached. */
  events(): string[] {
    return this.attached ? this.subscriptions.map((subscription) => subscription.pattern) : [];
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    const active = this.subscriptions.splice(0, this.subscriptions.length);
    for (const subscription of active) {
      try {
        subscription.unsubscribe();
      } catch {
        // Detach must stay safe even when an unsubscribe implementation throws.
      }
    }
    this.disposeHandle = undefined;
  }

  private handleEvent(event: NexusEvent): void {
    try {
      const payload: Record<string, unknown> = isRecord(event.payload) ? event.payload : {};
      const correlationId = firstNonEmptyString(
        payload.correlationId,
        payload.runId,
        event.correlationId,
      );
      const causationId = firstNonEmptyString(event.causationId, payload.causationId);
      const agentRunId = asNonEmptyString(payload.runId);
      const providerRequestId = asNonEmptyString(payload.requestId);

      this.recordLog(event, correlationId, causationId, agentRunId, providerRequestId);
      this.recordMetrics(event.type, payload);
      if (this.isFailure(event.type, payload)) {
        this.recordDiagnostic(event, payload, correlationId, causationId, agentRunId, providerRequestId);
      }
    } catch {
      // Last-resort isolation: the event handler must never throw.
    }
  }

  private recordLog(
    event: NexusEvent,
    correlationId: string | undefined,
    causationId: string | undefined,
    agentRunId: string | undefined,
    providerRequestId: string | undefined,
  ): void {
    const logger = this.logger;
    if (logger === undefined) return;
    const fields: LogFields = {
      eventType: event.type,
      correlationId,
      causationId,
      source: event.source,
      payloadSummary: this.summarizePayload(event.payload),
    };
    if (agentRunId !== undefined) fields.agentRunId = agentRunId;
    if (providerRequestId !== undefined) fields.providerRequestId = providerRequestId;
    this.guardSink("logger", () => {
      logger.info("runtime event", fields);
    });
  }

  private recordMetrics(eventType: string, payload: Record<string, unknown>): void {
    const metrics = this.metrics;
    if (metrics === undefined) return;

    if (eventType === ProviderEventTypes.RequestCompleted || eventType === ProviderEventTypes.RequestFailed) {
      const providerId = asNonEmptyString(payload.providerId) ?? "unknown";
      const modelId = asNonEmptyString(payload.modelId) ?? "unknown";
      const fallbackOutcome =
        eventType === ProviderEventTypes.RequestCompleted ? "success" : "error";
      const outcome = asNonEmptyString(payload.outcome) ?? fallbackOutcome;
      const labels: MetricLabels = { providerId, modelId, outcome };
      this.guardSink("metrics", () => {
        metrics.increment("nexus.provider.requests", 1, labels);
      });
      const durationMs = payload.durationMs;
      if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
        this.guardSink("metrics", () => {
          metrics.observe("nexus.provider.request.duration", durationMs, labels);
        });
      }
      return;
    }

    if (
      eventType === AgentEventTypes.RunSucceeded ||
      eventType === AgentEventTypes.RunFailed ||
      eventType === AgentEventTypes.RunCancelled
    ) {
      const fallbackStatus =
        eventType === AgentEventTypes.RunSucceeded
          ? "succeeded"
          : eventType === AgentEventTypes.RunFailed
            ? "failed"
            : "cancelled";
      const status = asNonEmptyString(payload.outcome) ?? fallbackStatus;
      this.guardSink("metrics", () => {
        metrics.increment("nexus.agent.runs", 1, { status });
      });
      return;
    }

    if (eventType === SessionEventTypes.MessageAppended) {
      const labels = sessionLabels(payload);
      this.guardSink("metrics", () => {
        metrics.increment("nexus.session.messages", 1, labels);
      });
      return;
    }

    if (eventType === SessionEventTypes.CheckpointSaved) {
      const labels = sessionLabels(payload);
      this.guardSink("metrics", () => {
        metrics.increment("nexus.session.checkpoints", 1, labels);
      });
      return;
    }

    if (eventType === SessionEventTypes.Resumed) {
      const labels = sessionLabels(payload);
      this.guardSink("metrics", () => {
        metrics.increment("nexus.session.resumed", 1, labels);
      });
    }
  }

  private isFailure(eventType: string, payload: Record<string, unknown>): boolean {
    if (eventType.endsWith(".failed")) return true;
    return isSerializedErrorLike(payload.error);
  }

  private recordDiagnostic(
    event: NexusEvent,
    payload: Record<string, unknown>,
    correlationId: string | undefined,
    causationId: string | undefined,
    agentRunId: string | undefined,
    providerRequestId: string | undefined,
  ): void {
    const diagnostics = this.diagnostics;
    if (diagnostics === undefined) return;
    const errorPayload = isSerializedErrorLike(payload.error) ? payload.error : undefined;
    const category = asNonEmptyString(payload.category);
    const code = errorPayload?.code ?? defaultErrorCode(event.type);
    const message =
      errorPayload?.message ??
      asNonEmptyString(payload.message) ??
      "Event " + event.type + " reported a failure";
    const context: Record<string, unknown> = {
      eventType: event.type,
      eventId: event.id,
      source: event.source,
    };
    if (correlationId !== undefined) context.correlationId = correlationId;
    if (causationId !== undefined) context.causationId = causationId;
    if (agentRunId !== undefined) context.agentRunId = agentRunId;
    if (providerRequestId !== undefined) context.providerRequestId = providerRequestId;
    if (category !== undefined) context.category = category;
    const entry: DiagnosticEntryInput = {
      severity: "error",
      code,
      message,
      moduleId: "nexus.observability",
      context,
    };
    if (errorPayload !== undefined) entry.error = errorPayload;
    this.guardSink("diagnostics", () => {
      diagnostics.record(entry);
    });
  }

  private summarizePayload(payload: unknown): string {
    try {
      if (typeof payload === "string") return REDACTED;
      const sanitized = this.redactValue(payload, new WeakSet<object>());
      const json = JSON.stringify(sanitized);
      if (json === undefined) return "";
      return truncateSummary(json, OBSERVABILITY_PAYLOAD_SUMMARY_MAX_LENGTH);
    } catch {
      return "[unserializable]";
    }
  }

  private redactValue(value: unknown, seen: WeakSet<object>): unknown {
    if (value === null || typeof value !== "object") {
      if (typeof value === "bigint") return value.toString();
      return value;
    }
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Error) {
      const serialized = isSerializedErrorLike(value) ? value : { code: ErrorCodes.UNKNOWN, message: value.message };
      return this.redactValue(serialized, seen);
    }
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => this.redactValue(item, seen));
      }
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        result[key] = this.redactKeys.has(normalizeKey(key))
          ? REDACTED
          : this.redactValue(item, seen);
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }

  private guardSink(sink: string, call: () => void): void {
    try {
      call();
    } catch {
      this.noteSinkError(sink);
    }
  }

  private noteSinkError(sink: string): void {
    const metrics = this.metrics;
    if (metrics === undefined || this.countingSinkError) return;
    this.countingSinkError = true;
    try {
      metrics.increment("nexus.observability.sink_errors", 1, { sink });
    } catch {
      // Swallow recursive failure: a broken metrics sink must not escape or loop.
    } finally {
      this.countingSinkError = false;
    }
  }
}

/** Creates an {@link ObservabilityBridge} handle (call `attach()` to subscribe). */
export function createObservabilityBridge(options: ObservabilityBridgeOptions): ObservabilityBridge {
  return new ObservabilityBridge(options);
}

/**
 * Creates an {@link ObservabilityBridge} wired to the kernel's public
 * `events`, `metrics`, `diagnostics` and `logger` fields. Does not touch
 * kernel internals or services; `prefixes` / `redact` may be overridden.
 */
export function createKernelObservabilityBridge(
  kernel: KernelObservabilityTarget,
  options: KernelObservabilityBridgeOptions = {},
): ObservabilityBridge {
  if (!isRecord(kernel)) {
    throw new ValidationError("createKernelObservabilityBridge requires a kernel", {
      details: { option: "kernel" },
    });
  }
  if (!isRecord(options)) {
    throw new ValidationError("createKernelObservabilityBridge options must be an object", {
      details: { option: "options" },
    });
  }
  const bridgeOptions: ObservabilityBridgeOptions = { events: kernel.events };
  if (kernel.metrics !== undefined) bridgeOptions.metrics = kernel.metrics;
  if (kernel.diagnostics !== undefined) bridgeOptions.diagnostics = kernel.diagnostics;
  if (kernel.logger !== undefined) bridgeOptions.logger = kernel.logger;
  if (options.prefixes !== undefined) bridgeOptions.prefixes = options.prefixes;
  if (options.redact !== undefined) bridgeOptions.redact = options.redact;
  return new ObservabilityBridge(bridgeOptions);
}
