import { performance } from "node:perf_hooks";
import {
  createId,
  ProviderError,
  ProviderErrorCategories,
  ProviderEventTypes,
  ProviderMessageRoles,
  type DiagnosticSink,
  type EventOptions,
  type EventPublisher,
  type Logger,
  type MetricsRecorder,
  type ModelMetadata,
  type ModelRef,
  type NexusModule,
  type ProviderAdapter,
  type ProviderErrorCategory,
  type ProviderEventType,
  type ProviderHealth,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderRequestCompletedEventPayload,
  type ProviderRequestEventBase,
  type ProviderRequestEventPayload,
  type ProviderRequestFailedEventPayload,
  type ProviderRequestStartedEventPayload,
  type ProviderResponse,
  type ProviderStreamEvent,
  type SerializedNexusError,
} from "@nexus/contracts";

/** Validation issue reported in `ProviderError.details.issues` for invalid requests. */
export interface ProviderRequestValidationIssue {
  path: string;
  message: string;
}

interface CallContext {
  readonly method: string;
  readonly providerId: string;
  readonly modelId: string;
}

interface CallGuard {
  readonly signal: AbortSignal;
  race<T>(operation: Promise<T>): Promise<T>;
  dispose(): void;
}

const RETRYABLE_CATEGORIES: ReadonlySet<ProviderErrorCategory> = new Set<ProviderErrorCategory>([
  "rate-limit",
  "timeout",
  "unavailable",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isProviderErrorCategory(value: unknown): value is ProviderErrorCategory {
  return typeof value === "string" && (ProviderErrorCategories as readonly string[]).includes(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function invalidRequestError(
  issues: readonly ProviderRequestValidationIssue[],
  extra: Record<string, unknown> = {},
): ProviderError {
  const summary = issues.map((issue) => issue.path + ": " + issue.message).join("; ");
  return new ProviderError("Invalid provider request: " + summary, {
    retryable: false,
    details: {
      ...extra,
      category: "invalid-request",
      issues: issues.map((issue) => ({ path: issue.path, message: issue.message })),
    },
  });
}

function cancelledError(context: CallContext): ProviderError {
  return new ProviderError(
    'Provider "' + context.providerId + '" ' + context.method + " was cancelled",
    {
      retryable: false,
      details: {
        category: "cancelled",
        providerId: context.providerId,
        modelId: context.modelId,
        method: context.method,
      },
    },
  );
}

function timeoutError(context: CallContext, timeoutMs: number): ProviderError {
  return new ProviderError(
    'Provider "' + context.providerId + '" ' + context.method + " timed out after " + String(timeoutMs) + "ms",
    {
      retryable: true,
      details: {
        category: "timeout",
        providerId: context.providerId,
        modelId: context.modelId,
        method: context.method,
        timeoutMs,
      },
    },
  );
}

function unsupportedMethodError(context: CallContext, method: "invoke" | "stream"): ProviderError {
  return new ProviderError(
    'Provider "' +
      context.providerId +
      '" adapter does not support ' +
      method +
      "(); check the provider capability before calling",
    {
      retryable: false,
      details: {
        category: "invalid-request",
        providerId: context.providerId,
        modelId: context.modelId,
        method,
      },
    },
  );
}

function unavailableAdapterError(context: CallContext): ProviderError {
  return new ProviderError('Provider "' + context.providerId + '" adapter is not available', {
    retryable: false,
    details: {
      category: "provider-failed",
      providerId: context.providerId,
      modelId: context.modelId,
      method: context.method,
    },
  });
}

/** Keeps an adapter-classified ProviderError, adds a category when missing, wraps anything else. */
function toProviderFailure(error: unknown, context: CallContext): ProviderError {
  if (error instanceof ProviderError) {
    const category = error.details?.category;
    if (typeof category === "string" && category.length > 0) return error;
    return new ProviderError(error.message, {
      cause: error,
      retryable: error.retryable,
      details: {
        ...error.details,
        category: "provider-failed",
        providerId: context.providerId,
        modelId: context.modelId,
        method: context.method,
      },
    });
  }
  return new ProviderError(
    'Provider "' +
      context.providerId +
      '" ' +
      context.method +
      ' failed for model "' +
      context.modelId +
      '": ' +
      errorMessage(error),
    {
      cause: error,
      retryable: false,
      details: {
        category: "provider-failed",
        providerId: context.providerId,
        modelId: context.modelId,
        method: context.method,
      },
    },
  );
}

function validateMessages(messages: unknown, issues: ProviderRequestValidationIssue[]): void {
  if (!Array.isArray(messages)) {
    issues.push({ path: "messages", message: "messages must be an array" });
    return;
  }
  if (messages.length === 0) {
    issues.push({ path: "messages", message: "messages must contain at least one message" });
    return;
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message: unknown = messages[index];
    const path = "messages[" + String(index) + "]";
    if (!isRecord(message)) {
      issues.push({ path, message: "message must be an object" });
      continue;
    }
    if (typeof message.role !== "string" || !(ProviderMessageRoles as readonly string[]).includes(message.role)) {
      issues.push({
        path: path + ".role",
        message: "role must be one of " + ProviderMessageRoles.join(", "),
      });
    }
    if (message.toolCallId !== undefined && !isNonEmptyString(message.toolCallId)) {
      issues.push({ path: path + ".toolCallId", message: "toolCallId must be a non-empty string when provided" });
    }
    const content: unknown = message.content;
    if (typeof content === "string") continue;
    if (!Array.isArray(content)) {
      issues.push({ path: path + ".content", message: "content must be a string or an array of content parts" });
      continue;
    }
    if (content.length === 0) {
      issues.push({ path: path + ".content", message: "content parts must not be empty" });
      continue;
    }
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part: unknown = content[partIndex];
      const partPath = path + ".content[" + String(partIndex) + "]";
      if (!isRecord(part)) {
        issues.push({ path: partPath, message: "content part must be an object" });
        continue;
      }
      if (part.type === "text") {
        if (!isNonEmptyString(part.text)) {
          issues.push({ path: partPath + ".text", message: "text part requires a non-empty text string" });
        }
      } else if (part.type === "image") {
        if (!isNonEmptyString(part.url)) {
          issues.push({ path: partPath + ".url", message: "image part requires a non-empty url" });
        }
        if (part.mimeType !== undefined && !isNonEmptyString(part.mimeType)) {
          issues.push({ path: partPath + ".mimeType", message: "mimeType must be a non-empty string when provided" });
        }
      } else if (part.type === "file") {
        if (!isNonEmptyString(part.uri)) {
          issues.push({ path: partPath + ".uri", message: "file part requires a non-empty uri" });
        }
        if (part.mimeType !== undefined && !isNonEmptyString(part.mimeType)) {
          issues.push({ path: partPath + ".mimeType", message: "mimeType must be a non-empty string when provided" });
        }
      } else {
        issues.push({
          path: partPath + ".type",
          message: "unknown content part type " + JSON.stringify(part.type),
        });
      }
    }
  }
}

/**
 * Validates a ProviderRequest and throws ProviderError with details.category "invalid-request"
 * and a structured details.issues list when the request is malformed.
 */
export function validateProviderRequest(request: ProviderRequest): void {
  if (!isRecord(request)) {
    throw invalidRequestError([{ path: "request", message: "request must be an object" }]);
  }
  const issues: ProviderRequestValidationIssue[] = [];
  const model: unknown = request.model;
  let providerId: string | undefined;
  let modelId: string | undefined;
  if (!isRecord(model)) {
    issues.push({ path: "model", message: "model must be a ModelRef object" });
  } else {
    if (isNonEmptyString(model.providerId)) providerId = model.providerId;
    else issues.push({ path: "model.providerId", message: "providerId must be a non-empty string" });
    if (isNonEmptyString(model.modelId)) modelId = model.modelId;
    else issues.push({ path: "model.modelId", message: "modelId must be a non-empty string" });
    if (model.variant !== undefined && !isNonEmptyString(model.variant)) {
      issues.push({ path: "model.variant", message: "variant must be a non-empty string when provided" });
    }
  }
  validateMessages(request.messages, issues);

  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) {
      issues.push({ path: "tools", message: "tools must be an array" });
    } else {
      for (let index = 0; index < request.tools.length; index += 1) {
        const tool: unknown = request.tools[index];
        const path = "tools[" + String(index) + "]";
        if (!isRecord(tool)) {
          issues.push({ path, message: "tool definition must be an object" });
          continue;
        }
        if (!isNonEmptyString(tool.name)) {
          issues.push({ path: path + ".name", message: "tool name must be a non-empty string" });
        }
        if (tool.description !== undefined && typeof tool.description !== "string") {
          issues.push({ path: path + ".description", message: "description must be a string when provided" });
        }
        if (tool.parameters !== undefined && !isRecord(tool.parameters)) {
          issues.push({ path: path + ".parameters", message: "parameters must be an object when provided" });
        }
      }
    }
  }
  if (request.params !== undefined && !isRecord(request.params)) {
    issues.push({ path: "params", message: "params must be an object when provided" });
  }
  if (request.metadata !== undefined && !isRecord(request.metadata)) {
    issues.push({ path: "metadata", message: "metadata must be an object when provided" });
  }
  if (issues.length > 0) {
    const extra: Record<string, unknown> = {};
    if (providerId !== undefined) extra.providerId = providerId;
    if (modelId !== undefined) extra.modelId = modelId;
    throw invalidRequestError(issues, extra);
  }
}

function validateInvokeOptions(options: ProviderInvokeOptions): void {
  if (!isRecord(options)) {
    throw invalidRequestError([{ path: "options", message: "options must be an object" }]);
  }
  if (options.timeoutMs !== undefined) {
    if (
      typeof options.timeoutMs !== "number" ||
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs < 0
    ) {
      throw invalidRequestError([
        { path: "options.timeoutMs", message: "timeoutMs must be a finite number >= 0" },
      ]);
    }
  }
  if (options.metadata !== undefined && !isRecord(options.metadata)) {
    throw invalidRequestError([{ path: "options.metadata", message: "metadata must be an object when provided" }]);
  }
}

/**
 * Races adapter work against timeoutMs and the caller AbortSignal. The internal signal is
 * aborted on either condition so cooperative adapters can cancel too; non-cooperative adapters
 * cannot hang the caller because the guard rejects independently.
 */
function createCallGuard(options: ProviderInvokeOptions, context: CallContext): CallGuard {
  const controller = new AbortController();
  const deferred: { reject?: (error: ProviderError) => void } = {};
  const cancellation = new Promise<never>((_resolve, reject) => {
    deferred.reject = reject;
  });
  cancellation.catch(() => undefined);
  const externalSignal = options.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  };
  const settle = (error: ProviderError): void => {
    if (disposed) return;
    disposed = true;
    cleanup();
    deferred.reject?.(error);
    controller.abort(error);
  };
  function onExternalAbort(): void {
    settle(cancelledError(context));
  }

  if (externalSignal !== undefined) {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (options.timeoutMs !== undefined) {
    const timeoutMs = options.timeoutMs;
    timer = setTimeout(() => settle(timeoutError(context, timeoutMs)), timeoutMs);
    timer.unref?.();
  }

  const race = async <T>(operation: Promise<T>): Promise<T> => {
    operation.catch(() => undefined);
    return await Promise.race([operation, cancellation]);
  };
  const dispose = (): void => {
    disposed = true;
    cleanup();
  };
  return { signal: controller.signal, race, dispose };
}

/**
 * Invokes a provider adapter with request validation, timeout and cancellation enforcement.
 * Timeout rejects with ProviderError category "timeout" (retryable), caller abort with
 * "cancelled", adapter failures with "provider-failed" (cause preserved).
 */
export async function invokeProvider(
  adapter: ProviderAdapter,
  request: ProviderRequest,
  options: ProviderInvokeOptions = {},
): Promise<ProviderResponse> {
  validateProviderRequest(request);
  validateInvokeOptions(options);
  const context: CallContext = {
    method: "invoke",
    providerId: request.model.providerId,
    modelId: request.model.modelId,
  };
  const invoke = adapter?.invoke;
  if (typeof invoke !== "function") {
    throw unsupportedMethodError(context, "invoke");
  }
  if (options.signal?.aborted === true) {
    throw cancelledError(context);
  }
  const guard = createCallGuard(options, context);
  try {
    let operation: Promise<ProviderResponse>;
    try {
      operation = Promise.resolve(invoke.call(adapter, request, { ...options, signal: guard.signal }));
    } catch (error) {
      throw toProviderFailure(error, context);
    }
    try {
      return await guard.race(operation);
    } catch (error) {
      throw toProviderFailure(error, context);
    }
  } finally {
    guard.dispose();
  }
}

/**
 * Streams provider events with request validation, timeout and cancellation enforcement.
 * Terminal "error" events are mapped to ProviderError using their category/retryable fields.
 */
export async function* collectProviderStream(
  adapter: ProviderAdapter,
  request: ProviderRequest,
  options: ProviderInvokeOptions = {},
): AsyncGenerator<ProviderStreamEvent, void, void> {
  validateProviderRequest(request);
  validateInvokeOptions(options);
  const context: CallContext = {
    method: "stream",
    providerId: request.model.providerId,
    modelId: request.model.modelId,
  };
  const stream = adapter?.stream;
  if (typeof stream !== "function") {
    throw unsupportedMethodError(context, "stream");
  }
  if (options.signal?.aborted === true) {
    throw cancelledError(context);
  }
  const guard = createCallGuard(options, context);
  let iterator: AsyncIterator<ProviderStreamEvent> | undefined;
  let completed = false;
  try {
    let iterable: AsyncIterable<ProviderStreamEvent>;
    try {
      iterable = stream.call(adapter, request, { ...options, signal: guard.signal });
    } catch (error) {
      throw toProviderFailure(error, context);
    }
    if (iterable === null || iterable === undefined || typeof iterable[Symbol.asyncIterator] !== "function") {
      throw new ProviderError('Provider "' + context.providerId + '" stream() did not return an async iterable', {
        retryable: false,
        details: {
          category: "provider-failed",
          providerId: context.providerId,
          modelId: context.modelId,
          method: context.method,
        },
      });
    }
    iterator = iterable[Symbol.asyncIterator]();
    while (true) {
      let result: IteratorResult<ProviderStreamEvent>;
      try {
        result = await guard.race(iterator.next());
      } catch (error) {
        throw toProviderFailure(error, context);
      }
      if (result.done === true) {
        completed = true;
        return;
      }
      const event: unknown = result.value;
      if (!isRecord(event) || typeof event.type !== "string") {
        throw new ProviderError('Provider "' + context.providerId + '" stream emitted an invalid event', {
          retryable: false,
          details: {
            category: "provider-failed",
            providerId: context.providerId,
            modelId: context.modelId,
            method: context.method,
          },
        });
      }
      if (event.type === "error") {
        const streamError: Record<string, unknown> = isRecord(event.error) ? event.error : {};
        const category: ProviderErrorCategory = isProviderErrorCategory(streamError.category)
          ? streamError.category
          : "provider-failed";
        const message = isNonEmptyString(streamError.message)
          ? streamError.message
          : 'Provider "' + context.providerId + '" stream reported an error';
        const retryable =
          typeof streamError.retryable === "boolean"
            ? streamError.retryable
            : RETRYABLE_CATEGORIES.has(category);
        throw new ProviderError(message, {
          retryable,
          details: {
            category,
            providerId: context.providerId,
            modelId: context.modelId,
            method: context.method,
          },
        });
      }
      yield event as ProviderStreamEvent;
    }
  } finally {
    guard.dispose();
    if (iterator?.return !== undefined && !completed) {
      try {
        const closing = iterator.return();
        void Promise.resolve(closing).catch(() => undefined);
      } catch {
        // Adapter cleanup failures after cancellation are intentionally ignored.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// ProviderRuntime — model catalog, adapter lifecycle and dispatch (Wave 02-B)
// ---------------------------------------------------------------------------

/** Structural view of ProviderRegistry so the runtime imports only @nexus/contracts. */
export interface ProviderRuntimeRegistry {
  has(providerId: string): boolean;
  list(): string[];
  create(providerId: string, config?: Record<string, unknown>): Promise<ProviderAdapter>;
}

/** Dependencies for ProviderRuntime; only the registry is required. */
export interface ProviderRuntimeOptions {
  registry: ProviderRuntimeRegistry;
  logger?: Logger;
  diagnostics?: DiagnosticSink;
  metrics?: MetricsRecorder;
  /**
   * Optional event publisher (structural: kernel.events / EventBus). When provided, invoke()
   * and stream() emit `nexus.provider.request.started` and one terminal
   * completed/failed event. Emission is best-effort; publisher failures never affect dispatch.
   */
  events?: EventPublisher;
  /**
   * Optional default provider id used by resolveRoute() when no model is passed
   * (Wave 02-E, ADR-024). Applied in the constructor only when the registry has
   * the provider; an unknown id is ignored with a logger warning so misconfigured
   * defaults never break runtime construction.
   */
  defaultProvider?: string;
  /**
   * Optional P01-3 reliability policy (disabled by default). When enabled,
   * retryable failures may be retried with jitter, a per-provider circuit
   * breaker may open, and `autoRoute` requests may fail over. See the P01-3
   * decision package; provider@1.1.0 and existing dispatch behavior are unchanged.
   */
  reliability?: {
    enabled?: boolean;
    maxRetries?: number;
    backoffBaseMs?: number;
    backoffCapMs?: number;
    failover?: boolean;
    breaker?: { failureThreshold?: number; windowMs?: number; openMs?: number };
  };
}

/** Normalized P01-3 reliability policy (internal; not exported). */
interface ResolvedReliabilityPolicy {
  readonly enabled: boolean;
  readonly maxRetries: number;
  readonly backoffBaseMs: number;
  readonly backoffCapMs: number;
  readonly failover: boolean;
  readonly breaker: { readonly failureThreshold: number; readonly windowMs: number; readonly openMs: number };
}

/** Per-provider circuit breaker state (in-memory only; P01-3 D3). */
interface BreakerState {
  state: "closed" | "open" | "half-open";
  failures: number;
  windowStart: number;
  openedAt: number;
  probeInFlight: boolean;
}

type ReliabilityPolicyInput = NonNullable<ProviderRuntimeOptions["reliability"]>;

const DEFAULT_BREAKER = { failureThreshold: 5, windowMs: 60_000, openMs: 30_000 } as const;

const DEFAULT_RELIABILITY: ResolvedReliabilityPolicy = {
  enabled: false,
  maxRetries: 2,
  backoffBaseMs: 200,
  backoffCapMs: 5_000,
  failover: true,
  breaker: { ...DEFAULT_BREAKER },
};

function normalizeReliabilityPolicy(input: ReliabilityPolicyInput | undefined): ResolvedReliabilityPolicy {
  if (input === undefined) return DEFAULT_RELIABILITY;
  const breaker = input.breaker ?? {};
  return {
    enabled: input.enabled ?? DEFAULT_RELIABILITY.enabled,
    maxRetries: Math.max(0, Math.floor(input.maxRetries ?? DEFAULT_RELIABILITY.maxRetries)),
    backoffBaseMs: Math.max(0, input.backoffBaseMs ?? DEFAULT_RELIABILITY.backoffBaseMs),
    backoffCapMs: Math.max(
      Math.max(0, input.backoffBaseMs ?? DEFAULT_RELIABILITY.backoffBaseMs),
      input.backoffCapMs ?? DEFAULT_RELIABILITY.backoffCapMs,
    ),
    failover: input.failover ?? DEFAULT_RELIABILITY.failover,
    breaker: {
      failureThreshold: Math.max(1, Math.floor(breaker.failureThreshold ?? DEFAULT_BREAKER.failureThreshold)),
      windowMs: Math.max(1, breaker.windowMs ?? DEFAULT_BREAKER.windowMs),
      openMs: Math.max(0, breaker.openMs ?? DEFAULT_BREAKER.openMs),
    },
  };
}

/** Structural guard: a usable registry must expose has(), list() and create() functions. */
function isProviderRuntimeRegistry(value: unknown): value is ProviderRuntimeRegistry {
  if (!isRecord(value)) return false;
  return (
    typeof value.has === "function" && typeof value.list === "function" && typeof value.create === "function"
  );
}

/** Module descriptor id used by createProviderRuntimeModule(). */
export const PROVIDER_RUNTIME_MODULE_ID = "nexus.core.provider-runtime";

/** Service key under which the module registers the ProviderRuntime instance. */
export const PROVIDER_RUNTIME_SERVICE_KEY = "nexus.core.providerRuntime";

const noopLogger: Logger = {
  level: "fatal",
  child() {
    return noopLogger;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
};

const CHAT_COMPLETION_CAPABILITY = "chat.completion";

function copyModel(model: ModelMetadata): ModelMetadata {
  return { ...model };
}

/** True when the resolved target can reuse the caller's request object unchanged. */
function isSameModel(request: ProviderRequest, target: ResolvedProviderRoute): boolean {
  return (
    request.model.providerId === target.providerId
    && request.model.modelId === target.modelId
    && request.model.variant === target.variant
  );
}

/**
 * Projects provider failures into a telemetry-safe summary.
 * Provider messages, details, causes and stacks may contain credentials or response data.
 * The original ProviderError is still returned to the caller; only logs, diagnostics and
 * events use this reduced representation.
 */
function serializeSafeProviderError(error: ProviderError, method: string): SerializedNexusError {
  const serialized: SerializedNexusError = {
    name: "ProviderError",
    code: error.code,
    message: "Provider " + method + " failed",
    retryable: error.retryable,
  };
  const category = error.details?.category;
  if (isProviderErrorCategory(category)) serialized.details = { category };
  return serialized;
}

/** Resolved routing target produced by `ProviderRuntime.resolveRoute()` (Wave 02-E). */
interface ResolvedProviderRoute {
  providerId: string;
  modelId: string;
  variant?: string;
}

/** One provider route with its cached model catalog (Wave 02-E `routes()`). */
interface ProviderRoute {
  providerId: string;
  models: readonly ModelMetadata[];
}

/** Hard capability requirements for P01-2 routing. Existing provider@1.1.0 fields only. */
interface RoutingRequirement {
  inputModalities?: readonly string[];
  outputModalities?: readonly string[];
  toolCalling?: boolean;
  streaming?: boolean;
  minContextWindow?: number;
  minMaxOutputTokens?: number;
}

/** P01-2 structured routing decision record. */
interface RoutingDecision {
  requirements: RoutingRequirement;
  candidates: ReadonlyArray<{ readonly providerId: string; readonly modelId: string }>;
  excluded: ReadonlyArray<{ readonly providerId: string; readonly modelId: string; readonly reason: string }>;
  selected?: { readonly providerId: string; readonly modelId: string; readonly variant?: string };
  decisionSource: "explicit" | "automatic" | "none";
  reason: string;
  timestamp: number;
}

/** Failure captured by `refreshAllModels()` and reported through `refreshErrors()` (Wave 02-E). */
interface ProviderRefreshError {
  providerId: string;
  error: ProviderError;
}

interface ParsedRouteString {
  providerId: string;
  modelId: string;
  variant?: string;
}

/** Router error: ProviderError category "invalid-request" with structured details. */
function routeError(message: string, details: Record<string, unknown>): ProviderError {
  return new ProviderError(message, {
    retryable: false,
    details: { category: "invalid-request", ...details },
  });
}

/**
 * Parses "provider/model" or "provider/model@variant". Returns undefined for any
 * malformed shape so the caller can raise one consistent invalid-request error.
 * The variant separator is the last "@" in the model segment; provider ids are
 * validated separately against the registry.
 */
function parseRouteString(value: string): ParsedRouteString | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return undefined;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  const providerId = value.slice(0, slash);
  const modelSegment = value.slice(slash + 1);
  if (providerId.length === 0 || providerId.includes("@") || /\s/.test(providerId)) return undefined;
  if (modelSegment.length === 0 || modelSegment.includes("/") || /\s/.test(modelSegment)) return undefined;
  const at = modelSegment.lastIndexOf("@");
  if (at === -1) {
    return modelSegment.length > 0 ? { providerId, modelId: modelSegment } : undefined;
  }
  if (at <= 0 || at === modelSegment.length - 1) return undefined;
  return { providerId, modelId: modelSegment.slice(0, at), variant: modelSegment.slice(at + 1) };
}

/**
 * Provider runtime service over a ProviderRegistry. Additive to the Wave 02-A
 * helpers (validateProviderRequest / invokeProvider / collectProviderStream):
 * it adds a per-provider model catalog, created-adapter lifecycle tracking and
 * capability-aware dispatch with optional logging, diagnostics and metrics.
 *
 * Rules decided in ADR-016:
 * - invoke()/stream() require an adapter already created via createAdapter();
 * - a provider that declares capabilities must declare "chat.completion";
 * - once a provider catalog is non-empty, requests for unlisted models are
 *   rejected; a provider whose catalog has not been refreshed (or is empty) is
 *   not restricted.
 */
export class ProviderRuntime {
  private readonly registry: ProviderRuntimeRegistry;
  private readonly logger: Logger;
  private readonly diagnostics?: DiagnosticSink;
  private readonly metrics?: MetricsRecorder;
  private events?: EventPublisher;
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly modelCatalog = new Map<string, ModelMetadata[]>();
  private readonly inFlightCreates = new Set<Promise<ProviderAdapter>>();
  private readonly inFlightDisposals = new Set<Promise<ProviderError | undefined>>();
  private readonly adapterCreationQueues = new Map<string, Promise<void>>();
  private readonly activeRequests = new Map<ProviderAdapter, number>();
  private readonly adapterIdleWaiters = new Map<ProviderAdapter, Set<() => void>>();
  private readonly lateDisposalFailures: Array<{ providerId: string; error: ProviderError }> = [];
  /** Adapters whose disposal has started: they never acquire a new request lease. */
  private readonly disposingAdapters = new WeakSet<ProviderAdapter>();
  private lifecycleState: "open" | "disposing" | "disposed" = "open";
  private disposeAllPromise: Promise<void> | undefined;
  private defaultProviderId: string | undefined;
  private readonly disabledProviders = new Set<string>();
  private readonly reliability: ResolvedReliabilityPolicy;
  private readonly breakers = new Map<string, BreakerState>();
  private lastRefreshErrors: ProviderRefreshError[] = [];

  constructor(options: ProviderRuntimeOptions) {
    if (!isRecord(options) || !isProviderRuntimeRegistry(options.registry)) {
      throw new ProviderError("ProviderRuntime requires a registry with has, list and create functions", {
        retryable: false,
        details: { category: "invalid-request" },
      });
    }
    this.registry = options.registry;
    this.logger = options.logger ?? noopLogger;
    this.diagnostics = options.diagnostics;
    this.metrics = options.metrics;
    this.events = options.events;
    this.reliability = normalizeReliabilityPolicy(options.reliability);
    const configuredDefault = options.defaultProvider;
    if (configuredDefault !== undefined) {
      if (isNonEmptyString(configuredDefault) && this.registry.has(configuredDefault)) {
        this.defaultProviderId = configuredDefault;
      } else {
        this.logger.warn("default provider is not registered; ignoring defaultProvider option", {
          providerId: configuredDefault,
        });
      }
    }
  }

  /**
   * Attaches (or clears) the event publisher used for `nexus.provider.request.*`
   * events (Wave 02-E, ADR-024). Additive: lets composition wire the kernel's
   * EventBus onto the kernel-owned runtime without re-constructing it, so
   * service identity and kernel shutdown/dispose ownership stay unchanged.
   */
  attachEvents(events: EventPublisher | undefined): void {
    this.events = events;
  }

  /**
   * Probes created adapters on demand. Providers without healthCheck() are
   * returned as undefined (unsupported). The hook has no signal or timeout;
   * a non-settling hook therefore keeps this call pending.
   *
   * Without a providerId this sweeps the created adapters sequentially and
   * fails fast: the first thrown or malformed result aborts the sweep and is
   * propagated (results gathered so far are discarded). An adapter disposed
   * after the sweep starts is skipped and omitted from the returned map.
   */
  async checkHealth(providerId?: string): Promise<ReadonlyMap<string, ProviderHealth | undefined>> {
    if (this.lifecycleState !== "open") throw this.runtimeClosedError(providerId ?? "", "healthCheck");
    const targets = providerId === undefined ? [...this.adapters.entries()] : [[providerId, this.adapters.get(providerId)] as const];
    const results = new Map<string, ProviderHealth | undefined>();
    for (const [id, adapter] of targets) {
      if (adapter === undefined) {
        throw new ProviderError(
          'Provider "' + id + '" has no created adapter; call createAdapter("' + id + '") before checkHealth()',
          { retryable: false, details: { category: "invalid-request", providerId: id, method: "healthCheck" } },
        );
      }
      if (this.adapters.get(id) !== adapter) continue;
      if (this.disposingAdapters.has(adapter)) {
        if (providerId !== undefined) throw this.adapterDisposingError(id, "healthCheck");
        continue;
      }
      const releaseRequest = this.acquireRequest(adapter);
      try {
        if (typeof adapter.healthCheck !== "function") {
          results.set(id, undefined);
          continue;
        }
        let health: unknown;
        try {
          health = await adapter.healthCheck();
        } catch (error) {
          const failure = new ProviderError('Provider "' + id + '" healthCheck failed', {
            cause: error,
            retryable: false,
            details: { category: "provider-failed", providerId: id, method: "healthCheck" },
          });
          this.captureFailure(id, undefined, "healthCheck", failure);
          throw failure;
        }
        const valid = isRecord(health)
          && (health.status === "healthy" || health.status === "degraded" || health.status === "unavailable")
          && typeof health.checkedAt === "string" && Number.isFinite(Date.parse(health.checkedAt))
          && (health.message === undefined || typeof health.message === "string");
        if (!valid) {
          const failure = new ProviderError('Provider "' + id + '" healthCheck returned an invalid result', {
            retryable: false,
            details: { category: "provider-failed", providerId: id, method: "healthCheck" },
          });
          this.captureFailure(id, undefined, "healthCheck", failure);
          throw failure;
        }
        const record = health as Record<string, unknown>;
        results.set(id, {
          status: record.status as ProviderHealth["status"],
          checkedAt: record.checkedAt as string,
          ...(record.message === undefined ? {} : { message: record.message as string }),
        });
      } finally {
        releaseRequest();
      }
    }
    return results;
  }

  // ----- Model catalog / discovery -----

  /**
   * Refreshes the cached model catalog from created adapters that implement
   * listModels(). Invalid entries (non-object, empty/mismatched providerId or
   * empty modelId) are skipped; entries are deduplicated by providerId+modelId
   * (first wins). Returns the freshly cached models for the refreshed providers.
   */
  async refreshModels(providerId?: string): Promise<ModelMetadata[]> {
    const targets = providerId === undefined ? [...this.adapters.keys()] : [providerId];
    const refreshed: ModelMetadata[] = [];
    const targetAdapters: Array<{ providerId: string; adapter: ProviderAdapter }> = [];
    for (const id of targets) {
      const adapter = this.adapters.get(id);
      if (adapter === undefined) {
        if (providerId !== undefined) {
          throw new ProviderError(
            'Provider "' + id + '" has no created adapter; call createAdapter("' + id + '") before refreshModels()',
            { retryable: false, details: { category: "invalid-request", providerId: id, method: "listModels" } },
          );
        }
        continue;
      }
      if (this.disposingAdapters.has(adapter)) {
        if (providerId !== undefined) throw this.adapterDisposingError(id, "listModels");
        continue;
      }
      targetAdapters.push({ providerId: id, adapter });
    }
    const releaseRequests = targetAdapters.map(({ adapter }) => this.acquireRequest(adapter));
    try {
      for (const { providerId: id, adapter } of targetAdapters) {
        if (typeof adapter.listModels !== "function") {
          if (this.lifecycleState === "open") this.modelCatalog.set(id, []);
          continue;
        }
        let listed: readonly ModelMetadata[];
        try {
          listed = await adapter.listModels();
        } catch (error) {
          const failure = new ProviderError('Provider "' + id + '" listModels failed: ' + errorMessage(error), {
            cause: error,
            retryable: false,
            details: { category: "provider-failed", providerId: id, method: "listModels" },
          });
          this.captureFailure(id, undefined, "listModels", failure);
          throw failure;
        }
        const valid: ModelMetadata[] = [];
        const seen = new Set<string>();
        if (Array.isArray(listed)) {
          for (const entry of listed as readonly unknown[]) {
            if (!isRecord(entry)) continue;
            if (entry.providerId !== id) continue;
            if (!isNonEmptyString(entry.modelId)) continue;
            const key = id + "\u0000" + entry.modelId;
            if (seen.has(key)) continue;
            seen.add(key);
            valid.push(copyModel(entry as unknown as ModelMetadata));
          }
        }
        if (this.lifecycleState === "open") this.modelCatalog.set(id, valid);
        refreshed.push(...valid.map(copyModel));
      }
    } finally {
      for (const releaseRequest of releaseRequests) releaseRequest();
    }
    return refreshed;
  }

  /** Returns cached model metadata for one provider or for all providers. */
  listModels(providerId?: string): ModelMetadata[] {
    if (providerId !== undefined) {
      return (this.modelCatalog.get(providerId) ?? []).map(copyModel);
    }
    const all: ModelMetadata[] = [];
    for (const models of this.modelCatalog.values()) {
      all.push(...models.map(copyModel));
    }
    return all;
  }

  /** Cached models of a single provider (empty array when never refreshed). */
  modelsForProvider(providerId: string): ModelMetadata[] {
    return this.listModels(providerId);
  }

  /** Looks up a model in the cache; returns undefined when unknown. */
  resolveModel(ref: ModelRef): ModelMetadata | undefined {
    if (!isRecord(ref)) return undefined;
    const models = this.modelCatalog.get(ref.providerId);
    if (models === undefined) return undefined;
    const found = models.find((model) => model.modelId === ref.modelId);
    return found === undefined ? undefined : copyModel(found);
  }

  /** Like resolveModel but throws ProviderError invalid-request when unknown. */
  requireModel(ref: ModelRef): ModelMetadata {
    const model = this.resolveModel(ref);
    if (model === undefined) {
      const providerId = isRecord(ref) ? String(ref.providerId) : "";
      const modelId = isRecord(ref) ? String(ref.modelId) : "";
      throw new ProviderError(
        'Unknown model "' + providerId + "/" + modelId + '"; refresh models and use a listed model',
        { retryable: false, details: { category: "invalid-request", providerId, modelId } },
      );
    }
    return model;
  }

  // ----- Routing (Wave 02-E, ADR-024) -----

  /**
   * Sets or clears the default provider used by resolveRoute() when no model is
   * given. `null`/`undefined` clear the default. Any other value must be a
   * non-empty string naming a provider registered in the registry; otherwise
   * ProviderError category "invalid-request" is thrown.
   */
  setDefaultProvider(providerId: string | null | undefined): void {
    if (providerId === null || providerId === undefined) {
      this.defaultProviderId = undefined;
      return;
    }
    if (!isNonEmptyString(providerId)) {
      throw routeError("Default provider id must be a non-empty string", { providerId });
    }
    if (!this.registry.has(providerId)) {
      throw routeError('Cannot set default provider: provider "' + providerId + '" is not registered', {
        providerId,
      });
    }
    this.defaultProviderId = providerId;
  }

  /** Returns the configured default provider id, or undefined when none is set. */
  defaultProvider(): string | undefined {
    return this.defaultProviderId;
  }

  /**
   * Resolves a route string ("provider/model" or "provider/model@variant"), a
   * ModelRef or `undefined` (default provider + first listed model of that
   * provider) into a validated { providerId, modelId, variant? } target.
   *
   * Rules (ADR-024):
   * - `undefined` requires a default provider and a non-empty cached catalog for
   *   it; the first listed model is chosen. Empty catalogs never resolve to an
   *   empty model id.
   * - The provider must be registered in the registry.
   * - When the provider's cached catalog is non-empty, the model must be listed;
   *   before a catalog exists any non-empty model id is accepted (same rule as
   *   invoke/stream).
   * - Malformed inputs and unknown providers/models throw ProviderError category
   *   "invalid-request" with structured details.
   */
  resolveRoute(model?: ModelRef | string | undefined): ResolvedProviderRoute {
    let providerId: string;
    let modelId: string;
    let variant: string | undefined;

    if (model === undefined) {
      const defaultId = this.defaultProviderId;
      if (defaultId === undefined) {
        throw routeError("No default provider is configured; call setDefaultProvider() or pass a model route", {});
      }
      providerId = defaultId;
      const catalog = this.modelCatalog.get(defaultId);
      const first = catalog !== undefined && catalog.length > 0 ? catalog[0] : undefined;
      if (first === undefined) {
        throw routeError(
          'Default provider "' + defaultId + '" has no listed models; refresh models or pass an explicit model route',
          { providerId: defaultId },
        );
      }
      modelId = first.modelId;
    } else if (typeof model === "string") {
      const parsed = parseRouteString(model);
      if (parsed === undefined) {
        throw routeError("Invalid model route string; expected \"provider/model\" or \"provider/model@variant\"", {
          route: model,
        });
      }
      providerId = parsed.providerId;
      modelId = parsed.modelId;
      variant = parsed.variant;
    } else if (isRecord(model)) {
      if (!isNonEmptyString(model.providerId)) {
        throw routeError("Model route providerId must be a non-empty string", {
          providerId: model.providerId,
        });
      }
      if (!isNonEmptyString(model.modelId)) {
        throw routeError("Model route modelId must be a non-empty string", {
          providerId: model.providerId,
          modelId: model.modelId,
        });
      }
      if (model.variant !== undefined && !isNonEmptyString(model.variant)) {
        throw routeError("Model route variant must be a non-empty string when provided", {
          providerId: model.providerId,
          modelId: model.modelId,
          variant: model.variant,
        });
      }
      providerId = model.providerId;
      modelId = model.modelId;
      variant = model.variant;
    } else {
      throw routeError("Model route must be a string, a ModelRef object or undefined", {});
    }

    if (!this.registry.has(providerId)) {
      throw routeError('Cannot resolve route: provider "' + providerId + '" is not registered', {
        providerId,
        modelId,
      });
    }
    const catalog = this.modelCatalog.get(providerId);
    if (catalog !== undefined && catalog.length > 0) {
      if (!catalog.some((entry) => entry.modelId === modelId)) {
        throw routeError(
          'Model "' +
            modelId +
            '" is not listed by provider "' +
            providerId +
            '"; refresh models and use a listed model',
          {
            providerId,
            modelId,
            available: catalog.map((entry) => entry.modelId),
          },
        );
      }
    }
    const resolved: ResolvedProviderRoute = { providerId, modelId };
    if (variant !== undefined) resolved.variant = variant;
    return resolved;
  }

  /**
   * Aggregated catalog view across refreshable providers: one entry per provider
   * with a created adapter (currently registered in the registry), in registry
   * order, with copies of its cached models (empty when never refreshed).
   */
  routes(): ProviderRoute[] {
    const result: ProviderRoute[] = [];
    for (const providerId of this.registry.list()) {
      if (!this.adapters.has(providerId)) continue;
      const models = (this.modelCatalog.get(providerId) ?? []).map(copyModel);
      result.push({ providerId, models });
    }
    return result;
  }

  /**
   * P01-2 deterministic capability filter. Unknown capability does not satisfy a hard requirement.
   */
  private meetsRoutingRequirement(model: ModelMetadata, requirement: RoutingRequirement): string | null {
    if (requirement.inputModalities !== undefined) {
      for (const modality of requirement.inputModalities) {
        if (!model.inputModalities?.includes(modality)) {
          return 'missing input modality "' + modality + '"';
        }
      }
    }
    if (requirement.outputModalities !== undefined) {
      for (const modality of requirement.outputModalities) {
        if (!model.outputModalities?.includes(modality)) {
          return 'missing output modality "' + modality + '"';
        }
      }
    }
    if (requirement.toolCalling === true && model.toolCalling !== true) {
      return "missing tool calling";
    }
    if (requirement.streaming === true && model.streaming !== true) {
      return "missing streaming";
    }
    if (requirement.minContextWindow !== undefined) {
      if ((model.contextWindow ?? 0) < requirement.minContextWindow) {
        return "context window below " + requirement.minContextWindow;
      }
    }
    if (requirement.minMaxOutputTokens !== undefined) {
      if ((model.maxOutputTokens ?? 0) < requirement.minMaxOutputTokens) {
        return "max output tokens below " + requirement.minMaxOutputTokens;
      }
    }
    return null;
  }

  /**
   * P01-2 routing decision. Explicit provider/model wins; automatic routing uses discovery order.
   * Excludes only explicitly disabled providers. Health/quarantine enforcement is P01-3.
   */
  resolveRoutingDecision(input: {
    model?: ModelRef | string;
    requirements?: RoutingRequirement;
  } = {}): RoutingDecision {
    const requirements = input.requirements ?? {};
    const timestamp = Date.now();

    if (input.model !== undefined) {
      const resolved = this.resolveRoute(input.model);
      const catalog = this.modelCatalog.get(resolved.providerId) ?? [];
      const model = catalog.find((entry) => entry.modelId === resolved.modelId);
      if (model === undefined) {
        throw routeError("Resolved model is not available in the provider catalog", {
          providerId: resolved.providerId,
          modelId: resolved.modelId,
        });
      }
      const reason = this.meetsRoutingRequirement(model, requirements);
      if (reason !== null) {
        throw routeError("Explicit provider does not satisfy routing requirements: " + reason, {
          providerId: resolved.providerId,
          modelId: resolved.modelId,
          reason,
        });
      }
      return {
        requirements,
        candidates: [{ providerId: resolved.providerId, modelId: resolved.modelId }],
        excluded: [],
        selected: { providerId: resolved.providerId, modelId: resolved.modelId, variant: resolved.variant },
        decisionSource: "explicit",
        reason: "explicit provider selection satisfies requirements",
        timestamp,
      };
    }

    const candidates: Array<{ providerId: string; modelId: string }> = [];
    const excluded: Array<{ providerId: string; modelId: string; reason: string }> = [];
    for (const route of this.routes()) {
      if (this.disabledProviders.has(route.providerId)) {
        for (const model of route.models) {
          excluded.push({ providerId: route.providerId, modelId: model.modelId, reason: "provider disabled" });
        }
        continue;
      }
      for (const model of route.models) {
        const reason = this.meetsRoutingRequirement(model, requirements);
        if (reason === null) {
          candidates.push({ providerId: route.providerId, modelId: model.modelId });
        } else {
          excluded.push({ providerId: route.providerId, modelId: model.modelId, reason });
        }
      }
    }

    const selected = candidates.length > 0 ? candidates[0] : undefined;
    if (selected === undefined) {
      throw routeError("No provider satisfies routing requirements", {
        requirements,
        excluded,
      });
    }
    return {
      requirements,
      candidates,
      excluded,
      selected,
      decisionSource: "automatic",
      reason: "first eligible provider in discovery order",
      timestamp,
    };
  }

  isProviderDisabled(providerId: string): boolean {
    return this.disabledProviders.has(providerId);
  }

  disableProvider(providerId: string): void {
    this.disabledProviders.add(providerId);
  }

  enableProvider(providerId: string): void {
    this.disabledProviders.delete(providerId);
  }

  /**
   * Refreshes the cached catalog for every created adapter. A failing adapter
   * (listModels throwing) does not abort the sweep: its error is captured in
   * `refreshErrors()` and the remaining providers are still refreshed.
   * Returns the number of providers refreshed successfully (adapters without
   * listModels count as refreshed with an empty catalog).
   */
  async refreshAllModels(): Promise<number> {
    const errors: ProviderRefreshError[] = [];
    let refreshed = 0;
    for (const providerId of [...this.adapters.keys()]) {
      try {
        await this.refreshModels(providerId);
        refreshed += 1;
      } catch (error) {
        errors.push({
          providerId,
          error:
            error instanceof ProviderError
              ? error
              : new ProviderError('Provider "' + providerId + '" listModels failed: ' + errorMessage(error), {
                  cause: error,
                  retryable: false,
                  details: { category: "provider-failed", providerId, method: "listModels" },
                }),
        });
      }
    }
    this.lastRefreshErrors = errors;
    return refreshed;
  }

  /** Failures collected by the most recent `refreshAllModels()` call (copies). */
  refreshErrors(): ProviderRefreshError[] {
    return this.lastRefreshErrors.map((entry) => ({ providerId: entry.providerId, error: entry.error }));
  }

  // ----- Adapter lifecycle -----

  /** Whether an adapter is currently created for the provider. */
  hasAdapter(providerId: string): boolean {
    return this.adapters.has(providerId);
  }

  /**
   * Creates an adapter through the registry factory (which validates the
   * descriptor and contract gate) and tracks it. Re-creation creates the new
   * adapter first and then disposes the previous one; if the previous adapter
   * cannot be disposed the new adapter is disposed and the error is thrown.
   */
  createAdapter(providerId: string, config: Record<string, unknown> = {}): Promise<ProviderAdapter> {
    if (this.lifecycleState !== "open") {
      return Promise.reject(this.runtimeClosedError(providerId));
    }
    let resolveTask!: (adapter: ProviderAdapter) => void;
    let rejectTask!: (reason?: unknown) => void;
    const task = new Promise<ProviderAdapter>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });
    this.inFlightCreates.add(task);
    void task.then(
      () => this.inFlightCreates.delete(task),
      () => this.inFlightCreates.delete(task),
    );
    const previous = this.adapterCreationQueues.get(providerId) ?? Promise.resolve();
    const creation = previous.then(() => this.createAdapterInternal(providerId, config));
    const queueTail = creation.then(() => undefined, () => undefined);
    this.adapterCreationQueues.set(providerId, queueTail);
    void queueTail.then(() => {
      if (this.adapterCreationQueues.get(providerId) === queueTail) this.adapterCreationQueues.delete(providerId);
    });
    void creation.then(resolveTask, rejectTask);
    return task;
  }

  private async createAdapterInternal(providerId: string, config: Record<string, unknown>): Promise<ProviderAdapter> {
    const adapter = await this.registry.create(providerId, config);
    if (this.lifecycleState !== "open") {
      const failure = await this.trackDisposal(providerId, adapter);
      if (failure !== undefined) throw failure;
      throw this.runtimeClosedError(providerId);
    }
    const previous = this.adapters.get(providerId);
    if (previous !== undefined) {
      try {
        const failure = await this.trackDisposal(providerId, previous);
        if (failure !== undefined) throw failure;
      } catch (error) {
        // Never leave a failed-dispose adapter dispatchable.
        if (this.adapters.get(providerId) === previous) this.adapters.delete(providerId);
        this.modelCatalog.delete(providerId);
        try {
          await this.trackDisposal(providerId, adapter);
        } catch {
          // Best-effort cleanup of the replacement adapter; the original error wins.
        }
        throw error;
      }
      if (this.adapters.get(providerId) === previous) this.adapters.delete(providerId);
      this.modelCatalog.delete(providerId);
    }
    if (this.lifecycleState !== "open") {
      const failure = await this.trackDisposal(providerId, adapter);
      if (failure !== undefined) throw failure;
      throw this.runtimeClosedError(providerId);
    }
    this.adapters.set(providerId, adapter);
    this.logger.info("provider adapter created", { providerId });
    return adapter;
  }

  /** Disposes and forgets one adapter; returns false when none was created. */
  async disposeAdapter(providerId: string): Promise<boolean> {
    if (this.lifecycleState !== "open") return false;
    const adapter = this.adapters.get(providerId);
    if (adapter === undefined) return false;
    this.adapters.delete(providerId);
    this.modelCatalog.delete(providerId);
    const failure = await this.trackDisposal(providerId, adapter);
    if (failure !== undefined) throw failure;
    return true;
  }

  /**
   * Disposes every created adapter, attempting all of them. Failures are
   * aggregated into a single ProviderError (details.failures) after cleanup.
   */
  disposeAll(): Promise<void> {
    if (this.lifecycleState === "disposing") return this.disposeAllPromise as Promise<void>;
    if (this.lifecycleState === "disposed") return Promise.resolve();
    this.lifecycleState = "disposing";
    const task = this.disposeAllInternal();
    this.disposeAllPromise = task;
    return task;
  }

  private async disposeAllInternal(): Promise<void> {
    try {
      await Promise.allSettled([...this.inFlightCreates]);
      await Promise.all([...this.inFlightDisposals]);
      await this.disposeAdaptersAfterCreates();
    } finally {
      this.lifecycleState = "disposed";
    }
  }

  private async disposeAdaptersAfterCreates(): Promise<void> {
    const entries = [...this.adapters.entries()];
    for (const [, adapter] of entries) this.disposingAdapters.add(adapter);
    this.adapters.clear();
    this.modelCatalog.clear();
    const failures = this.lateDisposalFailures.splice(0);
    for (const [providerId, adapter] of entries) {
      try {
        await this.waitForAdapterIdle(adapter);
        await this.disposeInstance(providerId, adapter);
      } catch (error) {
        const failure =
          error instanceof ProviderError
            ? error
            : new ProviderError('Provider "' + providerId + '" adapter dispose failed: ' + errorMessage(error), {
                cause: error,
                retryable: false,
                details: { category: "provider-failed", providerId, method: "dispose" },
              });
        failures.push({ providerId, error: failure });
      }
    }
    if (failures.length > 0) {
      throw new ProviderError(
        "Failed to dispose " +
          String(failures.length) +
          " provider adapter(s): " +
          failures.map((failure) => failure.providerId).join(", "),
        {
          cause: failures[0]?.error,
          retryable: false,
          details: {
            category: "provider-failed",
            method: "disposeAll",
            failures: failures.map((failure) => ({
              providerId: failure.providerId,
              message: failure.error.message,
            })),
          },
        },
      );
    }
  }

  private trackDisposal(providerId: string, adapter: ProviderAdapter): Promise<ProviderError | undefined> {
    this.disposingAdapters.add(adapter);
    const task = (async (): Promise<ProviderError | undefined> => {
      try {
        await this.waitForAdapterIdle(adapter);
        await this.disposeInstance(providerId, adapter);
        return undefined;
      } catch (error) {
        const failure =
          error instanceof ProviderError
            ? error
            : new ProviderError('Provider "' + providerId + '" adapter dispose failed: ' + errorMessage(error), {
                cause: error,
                retryable: false,
                details: { category: "provider-failed", providerId, method: "dispose" },
              });
        if (this.lifecycleState !== "open") this.lateDisposalFailures.push({ providerId, error: failure });
        return failure;
      }
    })();
    this.inFlightDisposals.add(task);
    void task.then(() => this.inFlightDisposals.delete(task));
    return task;
  }

  private acquireRequest(adapter: ProviderAdapter): () => void {
    this.activeRequests.set(adapter, (this.activeRequests.get(adapter) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const active = this.activeRequests.get(adapter) ?? 0;
      if (active <= 1) {
        this.activeRequests.delete(adapter);
        const waiters = this.adapterIdleWaiters.get(adapter);
        this.adapterIdleWaiters.delete(adapter);
        for (const resolve of waiters ?? []) resolve();
      } else {
        this.activeRequests.set(adapter, active - 1);
      }
    };
  }

  private waitForAdapterIdle(adapter: ProviderAdapter): Promise<void> {
    if ((this.activeRequests.get(adapter) ?? 0) === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let waiters = this.adapterIdleWaiters.get(adapter);
      if (waiters === undefined) {
        waiters = new Set();
        this.adapterIdleWaiters.set(adapter, waiters);
      }
      waiters.add(resolve);
    });
  }

  private runtimeClosedError(providerId: string, method = "createAdapter"): ProviderError {
    return new ProviderError("Provider runtime is disposing or disposed", {
      retryable: false,
      details: { category: "invalid-request", method, providerId },
    });
  }

  private async disposeInstance(providerId: string, adapter: ProviderAdapter): Promise<void> {
    if (typeof adapter.dispose !== "function") return;
    try {
      await adapter.dispose();
    } catch (error) {
      const failure = new ProviderError('Provider "' + providerId + '" adapter dispose failed: ' + errorMessage(error), {
        cause: error,
        retryable: false,
        details: { category: "provider-failed", providerId, method: "dispose" },
      });
      this.captureFailure(providerId, undefined, "dispose", failure);
      throw failure;
    }
  }

  /** Circuit-breaker gate for one attempt; half-open admits a single probe. */
  private breakerGate(
    providerId: string,
    method: "invoke" | "stream",
  ): { allowed: boolean; probe: boolean; error?: ProviderError } {
    const now = Date.now();
    const state = this.breakerState(providerId, now);
    if (state.state === "closed") return { allowed: true, probe: false };
    if (state.state === "open") {
      return { allowed: false, probe: false, error: this.breakerError(providerId, method, "open") };
    }
    if (state.probeInFlight) {
      return { allowed: false, probe: false, error: this.breakerError(providerId, method, "half-open") };
    }
    state.probeInFlight = true;
    return { allowed: true, probe: true };
  }

  private breakerState(providerId: string, now: number): BreakerState {
    let state = this.breakers.get(providerId);
    if (state === undefined) {
      state = { state: "closed", failures: 0, windowStart: now, openedAt: 0, probeInFlight: false };
      this.breakers.set(providerId, state);
    }
    if (state.state === "open" && now - state.openedAt >= this.reliability.breaker.openMs) {
      state.state = "half-open";
      state.probeInFlight = false;
    }
    if (state.state === "closed" && now - state.windowStart > this.reliability.breaker.windowMs) {
      state.failures = 0;
      state.windowStart = now;
    }
    return state;
  }

  private breakerError(providerId: string, method: "invoke" | "stream", state: "open" | "half-open"): ProviderError {
    return new ProviderError('Provider "' + providerId + '" circuit is ' + state, {
      retryable: false,
      details: { category: "unavailable", providerId, method, breaker: state },
    });
  }

  private recordBreakerSuccess(providerId: string): void {
    const state = this.breakerState(providerId, Date.now());
    if (state.state === "half-open") {
      state.state = "closed";
      state.failures = 0;
      state.windowStart = Date.now();
      state.probeInFlight = false;
      return;
    }
    if (state.state === "closed") {
      state.failures = 0;
      state.windowStart = Date.now();
    }
  }

  private recordBreakerFailure(providerId: string): void {
    const now = Date.now();
    const state = this.breakerState(providerId, now);
    const policy = this.reliability.breaker;
    if (state.state === "half-open") {
      state.state = "open";
      state.openedAt = now;
      state.probeInFlight = false;
      return;
    }
    if (state.state !== "closed") return;
    if (now - state.windowStart > policy.windowMs) {
      state.failures = 0;
      state.windowStart = now;
    }
    state.failures += 1;
    if (state.failures >= policy.failureThreshold) {
      state.state = "open";
      state.openedAt = now;
    }
  }

  private clearBreakerProbe(providerId: string): void {
    const state = this.breakers.get(providerId);
    if (state !== undefined) state.probeInFlight = false;
  }

  private backoffDelayMs(attempt: number): number {
    const policy = this.reliability;
    const exponential = policy.backoffBaseMs * 2 ** Math.min(attempt, 10);
    const ceiling = Math.min(policy.backoffCapMs, exponential);
    if (ceiling <= 0) return 0;
    return Math.floor(Math.random() * ceiling);
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ----- Invocation -----

  /** Invokes a provider adapter through the runtime dispatch rules. */
  async invoke(request: ProviderRequest, options: ProviderInvokeOptions = {}): Promise<ProviderResponse> {
    validateProviderRequest(request);
    if (!this.reliability.enabled) {
      return this.executeInvoke(request.model.providerId, request.model.modelId, request, options);
    }
    return this.invokeWithReliability(request, options);
  }

  /** Streams provider events through the runtime dispatch rules. */
  async *stream(
    request: ProviderRequest,
    options: ProviderInvokeOptions = {},
  ): AsyncGenerator<ProviderStreamEvent, void, void> {
    validateProviderRequest(request);
    if (!this.reliability.enabled) {
      yield* this.executeStream(request.model.providerId, request.model.modelId, request, options);
      return;
    }
    yield* this.streamWithReliability(request, options);
  }

  /** One invoke attempt for an explicit target (Wave 02-E dispatch rules). */
  private async executeInvoke(
    providerId: string,
    modelId: string,
    request: ProviderRequest,
    options: ProviderInvokeOptions,
  ): Promise<ProviderResponse> {
    const adapter = this.requireAdapter(providerId, "invoke");
    this.requireCapability(adapter, providerId, "invoke");
    this.assertModelListed(providerId, modelId);
    const releaseRequest = this.acquireRequest(adapter);
    try {
      const requestId = createId("req");
      const startedAt = new Date().toISOString();
      const correlation = this.correlationFrom(options);
      const base = { providerId, modelId, requestId, method: "invoke" as const, startedAt, ...correlation };
      const startedPerf = performance.now();
      await this.emitRequestEvent(
        ProviderEventTypes.RequestStarted,
        { ...base } satisfies ProviderRequestStartedEventPayload,
        correlation.correlationId,
      );
      try {
        const response = await invokeProvider(adapter, request, options);
        this.observeDuration("nexus.provider.invoke.duration", startedPerf, providerId, modelId, "success");
        this.logger.info("provider invoke completed", { providerId, modelId });
        await this.emitRequestEvent(
          ProviderEventTypes.RequestCompleted,
          { ...base, durationMs: performance.now() - startedPerf, outcome: "success" } satisfies ProviderRequestCompletedEventPayload,
          correlation.correlationId,
        );
        return response;
      } catch (error) {
        const failure =
          error instanceof ProviderError
            ? error
            : toProviderFailure(error, { method: "invoke", providerId, modelId });
        this.observeDuration("nexus.provider.invoke.duration", startedPerf, providerId, modelId, "error");
        this.captureFailure(providerId, modelId, "invoke", failure);
        await this.emitRequestFailure(base, correlation.correlationId, failure, performance.now() - startedPerf);
        throw failure;
      }
    } finally {
      releaseRequest();
    }
  }

  /** One stream attempt for an explicit target (Wave 02-E dispatch rules). */
  private async *executeStream(
    providerId: string,
    modelId: string,
    request: ProviderRequest,
    options: ProviderInvokeOptions,
  ): AsyncGenerator<ProviderStreamEvent, void, void> {
    const adapter = this.requireAdapter(providerId, "stream");
    this.requireCapability(adapter, providerId, "stream");
    this.assertModelListed(providerId, modelId);
    const releaseRequest = this.acquireRequest(adapter);
    try {
      const requestId = createId("req");
      const startedAt = new Date().toISOString();
      const correlation = this.correlationFrom(options);
      const base = { providerId, modelId, requestId, method: "stream" as const, startedAt, ...correlation };
      const startedPerf = performance.now();
      await this.emitRequestEvent(
        ProviderEventTypes.RequestStarted,
        { ...base } satisfies ProviderRequestStartedEventPayload,
        correlation.correlationId,
      );
      try {
        for await (const event of collectProviderStream(adapter, request, options)) {
          yield event;
        }
        this.observeDuration("nexus.provider.stream.duration", startedPerf, providerId, modelId, "success");
        this.logger.info("provider stream completed", { providerId, modelId });
        await this.emitRequestEvent(
          ProviderEventTypes.RequestCompleted,
          { ...base, durationMs: performance.now() - startedPerf, outcome: "success" } satisfies ProviderRequestCompletedEventPayload,
          correlation.correlationId,
        );
      } catch (error) {
        const failure =
          error instanceof ProviderError
            ? error
            : toProviderFailure(error, { method: "stream", providerId, modelId });
        this.observeDuration("nexus.provider.stream.duration", startedPerf, providerId, modelId, "error");
        this.captureFailure(providerId, modelId, "stream", failure);
        await this.emitRequestFailure(base, correlation.correlationId, failure, performance.now() - startedPerf);
        throw failure;
      }
    } finally {
      releaseRequest();
    }
  }

  /** D0-D6: bounded retry, per-provider breaker, and optional autoRoute failover. */
  private async invokeWithReliability(
    request: ProviderRequest,
    options: ProviderInvokeOptions,
  ): Promise<ProviderResponse> {
    const policy = this.reliability;
    const targets = this.resolveDispatchTargets(request, options);
    let lastError: ProviderError | undefined;
    for (const target of targets) {
      const targetRequest: ProviderRequest = isSameModel(request, target)
        ? request
        : {
            ...request,
            model: {
              providerId: target.providerId,
              modelId: request.model.modelId,
              ...(request.model.variant === undefined ? {} : { variant: request.model.variant }),
            },
          };
      let candidateError: ProviderError | undefined;
      for (let attempt = 0; attempt <= policy.maxRetries; attempt += 1) {
        const gate = this.breakerGate(target.providerId, "invoke");
        if (!gate.allowed) {
          candidateError = gate.error;
          break;
        }
        try {
          const response = await this.executeInvoke(target.providerId, target.modelId, targetRequest, options);
          this.recordBreakerSuccess(target.providerId);
          return response;
        } catch (error) {
          const failure =
            error instanceof ProviderError
              ? error
              : toProviderFailure(error, { method: "invoke", providerId: target.providerId, modelId: target.modelId });
          if (gate.probe) this.clearBreakerProbe(target.providerId);
          if (!failure.retryable) {
            candidateError = failure;
            break;
          }
          this.recordBreakerFailure(target.providerId);
          candidateError = failure;
          if (attempt === policy.maxRetries) break;
          await this.delay(this.backoffDelayMs(attempt));
        }
      }
      lastError = candidateError;
      if (candidateError === undefined) break;
      if (candidateError.details?.breaker !== undefined) continue;
      if (!candidateError.retryable) break;
      if (!policy.failover || targets.length === 1) break;
    }
    throw lastError ?? new ProviderError("No provider target succeeded", {
      retryable: false,
      details: { category: "unavailable" },
    });
  }

  /** D0-D6 streaming variant: no retry after the first token, optional failover. */
  private async *streamWithReliability(
    request: ProviderRequest,
    options: ProviderInvokeOptions,
  ): AsyncGenerator<ProviderStreamEvent, void, void> {
    const policy = this.reliability;
    const targets = this.resolveDispatchTargets(request, options);
    let lastError: ProviderError | undefined;
    for (const target of targets) {
      const targetRequest: ProviderRequest = isSameModel(request, target)
        ? request
        : {
            ...request,
            model: {
              providerId: target.providerId,
              modelId: request.model.modelId,
              ...(request.model.variant === undefined ? {} : { variant: request.model.variant }),
            },
          };
      let candidateError: ProviderError | undefined;
      for (let attempt = 0; attempt <= policy.maxRetries; attempt += 1) {
        const gate = this.breakerGate(target.providerId, "stream");
        if (!gate.allowed) {
          candidateError = gate.error;
          break;
        }
        let started = false;
        let settled = false;
        try {
          for await (const event of this.executeStream(target.providerId, target.modelId, targetRequest, options)) {
            started = true;
            yield event;
          }
          settled = true;
          this.recordBreakerSuccess(target.providerId);
          return;
        } catch (error) {
          settled = true;
          const failure =
            error instanceof ProviderError
              ? error
              : toProviderFailure(error, { method: "stream", providerId: target.providerId, modelId: target.modelId });
          if (gate.probe) this.clearBreakerProbe(target.providerId);
          if (started) {
            // D1/D3: after the first stream event the request is terminal for this
            // attempt; a non-retryable error must not count as a breaker failure.
            if (failure.retryable) this.recordBreakerFailure(target.providerId);
            throw failure;
          }
          if (!failure.retryable) {
            candidateError = failure;
            break;
          }
          this.recordBreakerFailure(target.providerId);
          candidateError = failure;
          if (attempt === policy.maxRetries) break;
          await this.delay(this.backoffDelayMs(attempt));
        } finally {
          if (gate.probe && !settled) this.clearBreakerProbe(target.providerId);
        }
      }
      lastError = candidateError;
      if (candidateError === undefined) break;
      if (candidateError.details?.breaker !== undefined) continue;
      if (!candidateError.retryable) break;
      if (!policy.failover || targets.length === 1) break;
    }
    throw lastError ?? new ProviderError("No provider target streamed", {
      retryable: false,
      details: { category: "unavailable" },
    });
  }

  /** Resolves dispatch targets; autoRoute widens to same-model candidates in discovery order. */
  private resolveDispatchTargets(
    request: ProviderRequest,
    options: ProviderInvokeOptions,
  ): ResolvedProviderRoute[] {
    if (options.autoRoute !== true) {
      const target: ResolvedProviderRoute = {
        providerId: request.model.providerId,
        modelId: request.model.modelId,
      };
      if (request.model.variant !== undefined) target.variant = request.model.variant;
      return [target];
    }
    const targets: ResolvedProviderRoute[] = [];
    for (const route of this.routes()) {
      if (this.disabledProviders.has(route.providerId)) continue;
      if (!route.models.some((model) => model.modelId === request.model.modelId)) continue;
      const target: ResolvedProviderRoute = { providerId: route.providerId, modelId: request.model.modelId };
      if (request.model.variant !== undefined) target.variant = request.model.variant;
      targets.push(target);
    }
    if (targets.length === 0) {
      throw routeError("No provider lists model " + request.model.modelId + " for automatic routing", {
        providerId: request.model.providerId,
        modelId: request.model.modelId,
      });
    }
    return targets;
  }

  /** Reads correlationId/runId from ProviderInvokeOptions.metadata when present. */
  private correlationFrom(options: ProviderInvokeOptions): { correlationId?: string; runId?: string } {
    const metadata = options.metadata;
    if (!isRecord(metadata)) return {};
    const result: { correlationId?: string; runId?: string } = {};
    if (isNonEmptyString(metadata.correlationId)) result.correlationId = metadata.correlationId;
    if (isNonEmptyString(metadata.runId)) result.runId = metadata.runId;
    return result;
  }

  /** Best-effort event emission: a rejecting/throwing publisher never affects dispatch. */
  private async emitRequestEvent(
    type: ProviderEventType,
    payload: ProviderRequestEventPayload,
    correlationId?: string,
  ): Promise<void> {
    const events = this.events;
    if (events === undefined) return;
    const eventOptions: EventOptions = {};
    if (correlationId !== undefined) eventOptions.correlationId = correlationId;
    try {
      await events.emit(type, payload, eventOptions);
    } catch {
      // Event delivery is best-effort; listener failures must not change provider outcomes.
    }
  }

  private async emitRequestFailure(
    base: ProviderRequestEventBase,
    correlationId: string | undefined,
    failure: ProviderError,
    durationMs: number,
  ): Promise<void> {
    const category = failure.details?.category;
    const payload: ProviderRequestFailedEventPayload = {
      ...base,
      durationMs,
      outcome: "error",
      error: serializeSafeProviderError(failure, base.method),
    };
    if (isProviderErrorCategory(category)) payload.category = category;
    await this.emitRequestEvent(ProviderEventTypes.RequestFailed, payload, correlationId);
  }

  private adapterDisposingError(providerId: string, method: string): ProviderError {
    return new ProviderError(
      'Provider "' + providerId + '" adapter is being disposed; call createAdapter("' + providerId + '") after disposal completes',
      { retryable: false, details: { category: "unavailable", providerId, method } },
    );
  }

  private requireAdapter(providerId: string, method: "invoke" | "stream"): ProviderAdapter {
    if (this.lifecycleState !== "open") throw this.runtimeClosedError(providerId, method);
    const adapter = this.adapters.get(providerId);
    if (adapter === undefined) {
      throw new ProviderError(
        'Provider "' + providerId + '" has no created adapter; call createAdapter("' + providerId + '") before ' + method,
        { retryable: false, details: { category: "invalid-request", providerId, method } },
      );
    }
    if (this.disposingAdapters.has(adapter)) throw this.adapterDisposingError(providerId, method);
    return adapter;
  }

  /**
   * Capability rule: adapters that declare any capabilities must declare
   * "chat.completion"; adapters that declare none are treated as unconstrained
   * (Wave 01 adapters without capabilities stay usable).
   */
  private requireCapability(adapter: ProviderAdapter, providerId: string, method: "invoke" | "stream"): void {
    const capabilities = adapter.descriptor.capabilities;
    if (!Array.isArray(capabilities) || capabilities.length === 0) return;
    if (capabilities.some((capability) => capability.id === CHAT_COMPLETION_CAPABILITY)) return;
    throw new ProviderError('Missing capability "' + CHAT_COMPLETION_CAPABILITY + '"', {
      retryable: false,
      details: {
        category: "invalid-request",
        capability: CHAT_COMPLETION_CAPABILITY,
        providerId,
        method,
        available: capabilities.map((capability) => capability.id),
      },
    });
  }

  /** Unknown-model rule: enforce the catalog only when it has entries for the provider. */
  private assertModelListed(providerId: string, modelId: string): void {
    const models = this.modelCatalog.get(providerId);
    if (models === undefined || models.length === 0) return;
    if (models.some((model) => model.modelId === modelId)) return;
    throw new ProviderError(
      'Model "' + modelId + '" is not listed by provider "' + providerId + '"; refresh models and use a listed model',
      { retryable: false, details: { category: "invalid-request", providerId, modelId } },
    );
  }

  private observeDuration(
    name: string,
    startedAt: number,
    providerId: string,
    modelId: string,
    outcome: "success" | "error",
  ): void {
    if (this.metrics === undefined) return;
    this.metrics.observe(name, performance.now() - startedAt, { providerId, modelId, outcome });
  }

  private captureFailure(
    providerId: string,
    modelId: string | undefined,
    method: string,
    error: ProviderError,
  ): void {
    this.logger.warn("provider " + method + " failed", {
      providerId,
      modelId,
      category: isProviderErrorCategory(error.details?.category) ? error.details?.category : undefined,
      error: "Provider " + method + " failed",
    });
    if (this.diagnostics === undefined) return;
    this.diagnostics.record({
      severity: "error",
      code: error.code,
      message: "Provider " + method + " failed",
      moduleId: "nexus.provider-runtime",
      context: {
        providerId,
        modelId,
        method,
        ...(isProviderErrorCategory(error.details?.category) ? { category: error.details.category } : {}),
      },
      error: serializeSafeProviderError(error, method),
    });
  }
}

/**
 * Optional NexusModule wrapper for a ProviderRuntime. On init it registers the
 * runtime under "nexus.core.providerRuntime" (when that key is free) and on
 * dispose it calls runtime.disposeAll(). The kernel API is unchanged.
 */
export function createProviderRuntimeModule(runtime: ProviderRuntime): NexusModule {
  return {
    descriptor: {
      id: PROVIDER_RUNTIME_MODULE_ID,
      version: "1.0.0",
      description: "Provider runtime: model catalog, adapter lifecycle and dispatch",
      provides: [PROVIDER_RUNTIME_SERVICE_KEY],
    },
    init(context) {
      if (!context.services.has(PROVIDER_RUNTIME_SERVICE_KEY)) {
        context.services.register(PROVIDER_RUNTIME_SERVICE_KEY, runtime);
      }
    },
    async dispose() {
      await runtime.disposeAll();
    },
  };
}
