import {
  ProviderError,
  ProviderErrorCategories,
  ProviderMessageRoles,
  type ProviderAdapter,
  type ProviderErrorCategory,
  type ProviderInvokeOptions,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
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
