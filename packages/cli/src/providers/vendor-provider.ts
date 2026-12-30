import { isIP } from "node:net";
import {
  ProviderError,
  ValidationError,
  type ModelMetadata,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderFactory,
  type ProviderHealth,
  type ProviderInvokeOptions,
  type ProviderMessage,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
  type ProviderTokenUsage,
  type ToolCall,
  type ProviderFinishReason,
} from "@nexus/contracts";

const VENDOR_PROVIDER_ID = "vendor.openai-compatible";
const VENDOR_PROVIDER_NAME = "Vendor OpenAI-compatible provider";
const VENDOR_PROVIDER_VERSION = "1.0.0";
const VENDOR_CONTRACT_VERSION = "1.1.0";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_AUTH_TYPE: "header" | "bearer" | "none" = "bearer";
const DEFAULT_HEADER_NAME = "Authorization";
const STREAM_USAGE_GRACE_MS = 250;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_PENDING_SSE_EVENT_BYTES = 64 * 1024;

export type VendorAuthType = "header" | "bearer" | "none";

export interface VendorProviderOptions {
  /**
   * How a gateway streams a tool call's `id` and `function.name` (never inferred from the data).
   * - `"incremental"` (default): each non-empty value is a fragment and is appended.
   * - `"repeated"`: each non-empty value is the complete value, possibly sent again on later
   *   chunks; a value that differs from the first one is a protocol error.
   */
  toolCallIdentity?: "incremental" | "repeated";
  baseUrl?: string;
  /** Allows plain HTTP only for localhost, loopback and private-network IP addresses. */
  allowInsecureHttp?: boolean;
  apiKey?: string;
  modelCatalog?: readonly string[];
  auth?: {
    type?: VendorAuthType;
    headerName?: string;
  };
  fetch?: typeof fetch;
}

export const vendorProviderDescriptor: ProviderDescriptor = {
  id: VENDOR_PROVIDER_ID,
  name: VENDOR_PROVIDER_NAME,
  version: VENDOR_PROVIDER_VERSION,
  contractVersion: VENDOR_CONTRACT_VERSION,
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "tools", version: "1.0.0", optional: true },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
};

function fetchDefault(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  return fetch(url, init);
}

type FetchFn = typeof fetchDefault;

function resolveBaseUrl(options: VendorProviderOptions): string {
  let url: URL;
  try {
    url = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  } catch (cause) {
    throw new ValidationError('Vendor provider option "baseUrl" must be an absolute URL', {
      cause,
      details: { option: "baseUrl" },
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ValidationError('Vendor provider option "baseUrl" must use HTTPS or HTTP', {
      details: { option: "baseUrl", reason: "unsupported-protocol" },
    });
  }
  if (url.username !== "" || url.password !== "") {
    throw new ValidationError('Vendor provider option "baseUrl" must not contain credentials', {
      details: { option: "baseUrl", reason: "credentials-not-allowed" },
    });
  }
  if (url.search !== "" || url.hash !== "") {
    throw new ValidationError('Vendor provider option "baseUrl" must not contain a query or fragment', {
      details: { option: "baseUrl", reason: "query-or-fragment-not-allowed" },
    });
  }
  if (url.protocol === "http:") {
    if (options.allowInsecureHttp !== true) {
      throw new ValidationError('Vendor provider HTTP requires "allowInsecureHttp: true"', {
        details: { option: "allowInsecureHttp", reason: "http-disabled" },
      });
    }
    if (!isLocalOrPrivateHost(url.hostname)) {
      throw new ValidationError("Vendor provider HTTP is restricted to localhost and private IP addresses", {
        details: { option: "baseUrl", reason: "public-http-host" },
      });
    }
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;

  const addressType = isIP(host);
  if (addressType === 4) {
    const octets = host.split(".").map(Number);
    const first = octets[0];
    const second = octets[1];
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  if (addressType === 6) {
    return host === "::1" || host.startsWith("fc") || host.startsWith("fd");
  }
  return false;
}

function authHeaders(options: VendorProviderOptions): Record<string, string> {
  const auth = options.auth ?? {};
  const type = auth.type ?? DEFAULT_AUTH_TYPE;
  const headerName = auth.headerName ?? DEFAULT_HEADER_NAME;
  if (type === "none") return {};
  if (type === "header") {
    const apiKey = options.apiKey ?? "";
    return apiKey === "" ? {} : { [headerName]: apiKey };
  }
  // "bearer"
  const token = options.apiKey ?? "";
  return token === "" ? {} : { [headerName]: `Bearer ${token}` };
}

function buildUrl(base: string, path: string): string {
  return base + path;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  try {
    for (const [key, value] of headers.entries()) {
      record[key] = value;
    }
  } catch {
    // Headers not iterable in older environments; fall back to get.
  }
  return record;
}

function mapMessageContent(
  message: ProviderMessage,
): string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> {
  if (typeof message.content === "string") return message.content;
  if (message.content.some((part) => part.type === "file")) {
    throw throwProviderError("Vendor provider does not support file content parts", {
      category: "invalid-request",
    });
  }
  if (!message.content.some((part) => part.type === "image")) {
    return message.content
      .filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
  }

  const content: Array<
    { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
  > = [];
  for (const part of message.content) {
    if (part.type === "text") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      content.push({ type: "image_url", image_url: { url: part.url } });
    } else {
      throw throwProviderError("Vendor provider received an unsupported content part", { category: "invalid-request" });
    }
  }
  return content;
}

function mapRequestMessages(request: ProviderRequest): Record<string, unknown>[] {
  return request.messages.map((message) => {
    const content = mapMessageContent(message);
    if (message.role === "system") return { role: "system", content };
    if (message.role === "assistant") return { role: "assistant", content };
    if (message.role === "tool") return { role: "tool", content, tool_call_id: message.toolCallId };
    return { role: "user", content };
  });
}

function lastUserText(request: ProviderRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message !== undefined && message.role === "user") {
      const content = mapMessageContent(message);
      return typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    }
  }
  return "";
}

function mapUsage(value: unknown): ProviderTokenUsage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: ProviderTokenUsage = {};
  const input = value["prompt_tokens"] ?? value["input_tokens"];
  const output = value["completion_tokens"] ?? value["output_tokens"];
  const total = value["total_tokens"];
  if (isNonNegativeNumber(input)) usage.inputTokens = input as number;
  if (isNonNegativeNumber(output)) usage.outputTokens = output as number;
  if (isNonNegativeNumber(total)) usage.totalTokens = total as number;
  if (Object.keys(usage).length === 0) return undefined;
  return usage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function mapFinishReason(reason: unknown): ProviderFinishReason {
  if (typeof reason !== "string" || reason.length === 0) return "stop";
  const mapped: Record<string, ProviderFinishReason> = {
    stop: "stop",
    length: "length",
    tool_calls: "tool-calls",
    content_filter: "content_filter",
    error: "error",
    cancelled: "cancelled",
  };
  return mapped[reason] ?? "stop";
}

function mapToolCall(value: unknown): ToolCall {
  if (!isRecord(value)) {
    throw throwProviderError("Vendor provider returned an invalid tool call", {});
  }
  const id = value["id"];
  const functionValue = value["function"];
  const name = isRecord(functionValue) ? functionValue["name"] : undefined;
  const argumentsValue = isRecord(functionValue) ? functionValue["arguments"] : undefined;
  if (!isNonEmptyString(id) || !isNonEmptyString(name)) {
    throw throwProviderError("Vendor provider returned a tool call missing an id or name", {});
  }
  return { id, name, arguments: parseToolArguments(name, argumentsValue) };
}

/** OpenAI sends arguments as a JSON string; some compatible gateways send an object. */
function parseToolArguments(name: string, value: unknown): Record<string, unknown> {
  if (value === undefined || value === "") return {};
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch (cause) {
      throw throwProviderError(`Vendor provider returned invalid JSON arguments for tool "${name}"`, { cause });
    }
  }
  if (!isRecord(parsed)) {
    throw throwProviderError(`Vendor provider returned non-object arguments for tool "${name}"`, {});
  }
  return parsed;
}

function toolsBody(request: ProviderRequest): Record<string, unknown> {
  if (request.tools === undefined || request.tools.length === 0) return {};
  return {
    tools: request.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    })),
  };
}

interface PendingToolCall {
  id: string;
  name: string;
  argumentsText: string;
  argumentsObject?: unknown;
  hasArgumentsObject: boolean;
}

function appendIdentity(current: string, fragment: unknown, mode: NonNullable<VendorProviderOptions["toolCallIdentity"]>): string {
  if (typeof fragment !== "string" || fragment === "") return current;
  if (mode === "incremental" || current === "") return current + fragment;
  if (fragment !== current) {
    throw throwProviderError("Vendor provider stream changed a tool call id or name in repeated mode", {});
  }
  return current;
}

/** Folds one `delta.tool_calls` array into the calls pending for this stream, keyed by index. */
function accumulateToolCalls(
  pending: Map<number, PendingToolCall>,
  value: unknown,
  mode: NonNullable<VendorProviderOptions["toolCallIdentity"]>,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw throwProviderError("Vendor provider stream returned non-object delta.tool_calls", {});
  }
  value.forEach((entry: unknown, position) => {
    if (!isRecord(entry)) {
      throw throwProviderError("Vendor provider stream returned a non-object tool call", {});
    }
    const index = typeof entry["index"] === "number" ? entry["index"] : position;
    const call = pending.get(index) ?? { id: "", name: "", argumentsText: "", hasArgumentsObject: false };
    pending.set(index, call);
    call.id = appendIdentity(call.id, entry["id"], mode);
    const fn = entry["function"];
    if (!isRecord(fn)) return;
    call.name = appendIdentity(call.name, fn["name"], mode);
    const args = fn["arguments"];
    if (typeof args === "string") call.argumentsText += args;
    else if (args !== undefined) {
      call.argumentsObject = args;
      call.hasArgumentsObject = true;
    }
  });
}

/** Validates every pending call before any is emitted, in index order. */
function completeToolCalls(pending: Map<number, PendingToolCall>): ToolCall[] {
  return [...pending]
    .sort(([left], [right]) => left - right)
    .map(([index, call]) => {
      if (!isNonEmptyString(call.id) || !isNonEmptyString(call.name)) {
        throw throwProviderError(`Vendor provider stream tool call ${index} is missing an id or name`, {});
      }
      const raw = call.hasArgumentsObject ? call.argumentsObject : call.argumentsText;
      return { id: call.id, name: call.name, arguments: parseToolArguments(call.name, raw) };
    });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function throwProviderError(
  message: string,
  context: { category?: string; status?: number; cause?: unknown; retryable?: boolean },
): ProviderError {
  return new ProviderError(message, {
    cause: context.cause,
    retryable: context.retryable ?? false,
    details: {
      category: context.category ?? "provider-failed",
      providerId: VENDOR_PROVIDER_ID,
      ...(context.status !== undefined ? { status: context.status } : {}),
    },
  });
}

function cancelledError(signal: AbortSignal): ProviderError {
  return throwProviderError("Vendor provider stream was cancelled", { category: "cancelled", cause: signal.reason });
}

/** Parses one SSE `data:` payload, rejecting corrupt JSON and in-band error objects. */
function parseStreamData(data: string, options: VendorProviderOptions): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch (cause) {
    throw throwProviderError("Vendor provider stream sent invalid JSON", { cause });
  }
  if (isRecord(parsed) && parsed["error"] !== undefined && parsed["error"] !== null) {
    const error = parsed["error"];
    const message = isRecord(error) ? error["message"] : error;
    const detail = isNonEmptyString(message) ? redactRemoteText(message, options) : "";
    throw throwProviderError(
      `Vendor provider stream reported an error${detail.length > 0 ? `: ${detail}` : ""}`,
      { cause: new ProviderError(detail || "Vendor provider stream reported an error", { retryable: false }) },
    );
  }
  return parsed;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const character of value) {
    const characterBytes = utf8ByteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactRemoteText(value: string, options: VendorProviderOptions): string {
  const apiKey = options.apiKey;
  if (apiKey === undefined || apiKey.length === 0) return truncateUtf8(value, MAX_ERROR_BODY_BYTES);

  let redacted = value.split(apiKey).join("[redacted]");
  const escapedCharacters = apiKey.split("").map((character) => {
    const alternatives = new Set([
      escapeRegExp(character),
      escapeRegExp(JSON.stringify(character).slice(1, -1)),
      escapeRegExp(`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`),
      ...(character === "/" ? [escapeRegExp("\\/")] : []),
    ]);
    return `(?:${[...alternatives].join("|")})`;
  });
  redacted = redacted.replace(new RegExp(escapedCharacters.join(""), "g"), "[redacted]");
  return truncateUtf8(redacted, MAX_ERROR_BODY_BYTES);
}

async function readErrorBody(response: Response, options: VendorProviderOptions): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";

  const decoder = new TextDecoder();
  let body = "";
  let totalBytes = 0;
  try {
    while (totalBytes < MAX_ERROR_BODY_BYTES) {
      const result = await reader.read();
      if (result.done) break;
      const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
      const chunk = result.value.subarray(0, remaining);
      body += decoder.decode(chunk, { stream: true });
      totalBytes += chunk.byteLength;
      if (result.value.byteLength > remaining || totalBytes === MAX_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    // Preserve the bounded portion already received; the HTTP status remains authoritative.
  } finally {
    body += decoder.decode();
    reader.releaseLock();
  }
  return redactRemoteText(body, options);
}

async function requestJson<T>(options: VendorProviderOptions, path: string, init?: RequestInit): Promise<T> {
  const base = resolveBaseUrl(options);
  const url = buildUrl(base, path);
  const fetchFn: FetchFn = options.fetch ?? fetchDefault;
  let response: Response;
  try {
    response = await fetchFn(url, {
      ...init,
      method: init?.method ?? "GET",
      headers: { ...authHeaders(options), ...init?.headers },
      redirect: "error",
    });
  } catch (error) {
    throw throwProviderError(
      `Vendor provider request failed: ${error instanceof Error ? error.message : String(error)}`,
      { category: "provider-failed", cause: error, retryable: false },
    );
  }
  if (!response.ok) {
    const body = await readErrorBody(response, options);
    const detail = body.length > 0 ? body : redactRemoteText(response.statusText, options);
    throw throwProviderError(
      `Vendor provider request failed with HTTP ${response.status}: ${detail}`,
      { category: "provider-failed", status: response.status, cause: new ProviderError(detail, { retryable: false }), retryable: false },
    );
  }
  return (await response.json()) as T;
}

async function requestStream(
  options: VendorProviderOptions,
  path: string,
  init: RequestInit,
): Promise<ReadableStream<Uint8Array>> {
  const base = resolveBaseUrl(options);
  const url = buildUrl(base, path);
  const fetchFn: FetchFn = options.fetch ?? fetchDefault;
  let response: Response;
  try {
    response = await fetchFn(url, {
      ...init,
      method: "POST",
      headers: { ...authHeaders(options), ...init?.headers },
      redirect: "error",
    });
  } catch (error) {
    throw throwProviderError(
      `Vendor provider stream request failed: ${error instanceof Error ? error.message : String(error)}`,
      { category: "provider-failed", cause: error, retryable: false },
    );
  }
  if (!response.ok) {
    const body = await readErrorBody(response, options);
    const detail = body.length > 0 ? body : redactRemoteText(response.statusText, options);
    throw throwProviderError(
      `Vendor provider stream request failed with HTTP ${response.status}: ${detail}`,
      { category: "provider-failed", status: response.status, cause: new ProviderError(detail, { retryable: false }), retryable: false },
    );
  }
  const stream = response.body;
  if (stream === null || stream === undefined) {
    throw throwProviderError("Vendor provider stream response has no body", {
      category: "provider-failed",
      retryable: false,
    });
  }
  return stream;
}

function createVendorAdapter(options: VendorProviderOptions): ProviderAdapter {
  const adapter: ProviderAdapter = {
    descriptor: vendorProviderDescriptor,
    async listModels(callOptions?: { signal?: AbortSignal }): Promise<readonly ModelMetadata[]> {
      const payload = await requestJson<{ data?: readonly unknown[] }>(options, "/models", { signal: callOptions?.signal });
      const data = Array.isArray(payload.data) ? payload.data : [];
      const models: ModelMetadata[] = [];
      for (const entry of data) {
        if (!isRecord(entry)) continue;
        const id = entry["id"];
        if (!isNonEmptyString(id)) continue;
        models.push({
          providerId: VENDOR_PROVIDER_ID,
          modelId: id,
          displayName: typeof entry["display_name"] === "string" ? entry["display_name"] : undefined,
          contextWindow: isNonNegativeNumber(entry["context_window"]) ? (entry["context_window"] as number) : undefined,
          maxOutputTokens: isNonNegativeNumber(entry["max_output_tokens"]) ? (entry["max_output_tokens"] as number) : undefined,
          inputModalities: Array.isArray(entry["input_modalities"])
            ? entry["input_modalities"].filter(isNonEmptyString)
            : undefined,
          outputModalities: Array.isArray(entry["output_modalities"])
            ? entry["output_modalities"].filter(isNonEmptyString)
            : undefined,
          toolCalling: entry["tool_calling"] === true,
          streaming: entry["streaming"] === true,
        });
      }
      return models;
    },
    async invoke(request: ProviderRequest, callOptions?: ProviderInvokeOptions): Promise<ProviderResponse> {
      const body = {
        model: request.model.modelId,
        messages: mapRequestMessages(request),
        stream: false,
        ...toolsBody(request),
      };
      const data = await requestJson<{
        choices?: readonly unknown[];
        model?: string;
        usage?: unknown;
      }>(options, "/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: callOptions?.signal,
      });
      const choices = Array.isArray(data.choices) ? data.choices : [];
      let content = "";
      let finishReason: ProviderFinishReason = "stop";
      const toolCalls: ToolCall[] = [];
      let usage: ProviderTokenUsage | undefined;
      let modelRef: string | undefined;
      for (const choice of choices) {
        if (!isRecord(choice)) continue;
        const message = choice["message"];
        if (isRecord(message)) {
          if (typeof message["content"] === "string") content += message["content"] as string;
          const toolCallsValue = message["tool_calls"];
          if (Array.isArray(toolCallsValue)) {
            for (const toolCall of toolCallsValue) {
              toolCalls.push(mapToolCall(toolCall));
            }
          }
        }
        if (typeof choice["finish_reason"] === "string") finishReason = mapFinishReason(choice["finish_reason"]);
      }
      if (isRecord(data.usage)) usage = mapUsage(data.usage);
      if (typeof data.model === "string") modelRef = data.model;
      return {
        content,
        finishReason,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(modelRef !== undefined ? { model: { providerId: VENDOR_PROVIDER_ID, modelId: modelRef } } : {}),
      };
    },
    async *stream(request: ProviderRequest, callOptions?: ProviderInvokeOptions): AsyncIterable<ProviderStreamEvent> {
      const body = {
        model: request.model.modelId,
        messages: mapRequestMessages(request),
        stream: true,
        ...toolsBody(request),
      };
      const signal = callOptions?.signal;
      const throwIfAborted = (): void => {
        if (signal?.aborted === true) throw cancelledError(signal);
      };
      throwIfAborted();
      let stream: ReadableStream<Uint8Array>;
      try {
        stream = await requestStream(options, "/chat/completions", {
          headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify(body),
          method: "POST",
          signal,
        });
      } catch (error) {
        throwIfAborted();
        throw error;
      }
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finishSeen = false;
      let finishGrace: Promise<void> | undefined;
      let finishTimer: ReturnType<typeof setTimeout> | undefined;
      let usageSeen = false;
      const pendingToolCalls = new Map<number, PendingToolCall>();
      let startSent = false;
      let streamedContent = "";
      let streamedFinishReason: ProviderFinishReason = "stop";
      let streamedUsage: ProviderTokenUsage | undefined;
      let streamedModel: { providerId: string; modelId: string } | undefined;
      const modelRef = { providerId: VENDOR_PROVIDER_ID, modelId: request.model.modelId };
      function* finish(): Generator<ProviderStreamEvent> {
        const toolCalls = completeToolCalls(pendingToolCalls);
        for (const toolCall of toolCalls) {
          throwIfAborted();
          yield { type: "tool-call", toolCall };
        }
        throwIfAborted();
        yield {
          type: "done",
          response: {
            content: streamedContent,
            finishReason: streamedFinishReason,
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
            ...(streamedUsage !== undefined ? { usage: streamedUsage } : {}),
            ...(streamedModel !== undefined ? { model: streamedModel } : {}),
          },
        };
      }
      // Cancelling settles a pending read even when the body is not tied to the signal.
      const cancelReader = (): void => {
        void reader.cancel(signal?.reason).catch(() => undefined);
      };
      signal?.addEventListener("abort", cancelReader, { once: true });
      let eventType = "";
      let eventData: string[] = [];
      let eventDataByteLength = 0;
      const throwSseErrorEvent = (data: string): never => {
        const detail = redactRemoteText(data, options);
        cancelReader();
        throw throwProviderError(
          `Vendor provider stream reported an error event${detail.length > 0 ? `: ${detail}` : ""}`,
          { ...(detail.length > 0 ? { cause: new ProviderError(detail, { retryable: false }) } : {}) },
        );
      };
      const throwOversizedSseEvent = (): never => {
        cancelReader();
        throw throwProviderError("Vendor provider stream event exceeded the size limit", {});
      };
      function* processSseEvent(): Generator<ProviderStreamEvent, "continue" | "done"> {
        if (eventData.length === 0) {
          if (eventType === "error") {
            eventType = "";
            throwSseErrorEvent("");
          }
          eventType = "";
          return "continue";
        }
        const data = eventData.join("\n");
        eventData = [];
        eventDataByteLength = 0;
        const currentEventType = eventType;
        eventType = "";
        if (currentEventType === "error") {
          throwSseErrorEvent(data);
        }
        if (data === "[DONE]") {
          return "done";
        }
        const parsed = parseStreamData(data, options);
        if (!isRecord(parsed)) return "continue";
        if (isRecord(parsed["usage"]) && streamedUsage === undefined) {
          const usage = mapUsage(parsed["usage"]);
          if (usage !== undefined) {
            streamedUsage = usage;
            usageSeen = true;
          }
        }
        const choices = parsed["choices"];
        if (!Array.isArray(choices) || choices.length === 0) return "continue";
        const choice = choices[0];
        if (!isRecord(choice)) return "continue";
        const delta = choice["delta"];
        const finishReason = choice["finish_reason"];
        if (!startSent) {
          yield { type: "start", model: modelRef };
          startSent = true;
        }
        if (isRecord(delta) && typeof delta["content"] === "string") {
          streamedContent += delta["content"] as string;
          if ((delta["content"] as string).length > 0) {
            yield { type: "delta", text: delta["content"] as string };
          }
        }
        if (isRecord(delta)) {
          accumulateToolCalls(pendingToolCalls, delta["tool_calls"], options.toolCallIdentity ?? "incremental");
        }
        if (typeof finishReason === "string" && finishReason.length > 0) {
          if (!finishSeen) {
            finishSeen = true;
            finishGrace = new Promise((resolve) => {
              finishTimer = setTimeout(resolve, STREAM_USAGE_GRACE_MS);
            });
          }
          streamedFinishReason = mapFinishReason(finishReason);
        }
        if (typeof parsed["model"] === "string" && streamedModel === undefined) {
          streamedModel = { providerId: VENDOR_PROVIDER_ID, modelId: parsed["model"] as string };
        }
        return "continue";
      }
      try {
        // The request may have been aborted after the response arrived but before the listener.
        throwIfAborted();
        while (true) {
          let readResult: { value?: Uint8Array; done: boolean };
          if (finishGrace === undefined) {
            readResult = await reader.read().catch((cause: unknown) => {
              throwIfAborted();
              throw throwProviderError("Vendor provider stream read failed", { cause });
            });
          } else {
            const pendingRead = reader.read().then(
              (result) => ({ type: "read" as const, result }),
              (cause: unknown) => {
                throwIfAborted();
                throw throwProviderError("Vendor provider stream read failed", { cause });
              },
            );
            const timedRead = finishGrace.then(() => ({ type: "timeout" as const }));
            const result = await Promise.race([pendingRead, timedRead]);
            if (result.type === "timeout") {
              cancelReader();
              break;
            }
            readResult = result.result;
          }
          const { value, done } = readResult;
          throwIfAborted();
          const chunk = value ?? new Uint8Array();
          let offset = 0;
          let flushed = false;
          while (done ? !flushed : offset < chunk.byteLength) {
            if (done) {
              buffer += `${decoder.decode()}\n`;
              flushed = true;
            } else {
              const size = Math.min(eventType === "error" ? 1 : 1024, chunk.byteLength - offset);
              buffer += decoder.decode(chunk.subarray(offset, offset + size), { stream: true });
              offset += size;
            }
            let newlineIndex: number;
            while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
              throwIfAborted();
              const line = buffer.slice(0, newlineIndex);
              buffer = buffer.slice(newlineIndex + 1);
              const trimmed = line.trim();
              if (trimmed === "") {
                const status = yield* processSseEvent();
                if (status === "done") {
                  yield* finish();
                  return;
                }
                continue;
              }
              if (trimmed.startsWith("event:")) {
                eventType = trimmed.slice(6).trim();
                if (eventType === "error" && eventDataByteLength > MAX_ERROR_BODY_BYTES) {
                  throwSseErrorEvent(eventData.join("\n"));
                }
                continue;
              }
              if (!trimmed.startsWith("data:")) continue;
              let data = line.slice(5);
              if (data.startsWith(" ")) data = data.slice(1);
              data = data.replace(/\r$/, "");
              if (data !== "") {
                const nextByteLength =
                  eventDataByteLength + (eventData.length > 0 ? 1 : 0) + utf8ByteLength(data);
                const dataLimit = eventType === "error" ? MAX_ERROR_BODY_BYTES : MAX_PENDING_SSE_EVENT_BYTES;
                if (nextByteLength > dataLimit) {
                  if (eventType === "error") throwSseErrorEvent([...eventData, data].join("\n"));
                  throwOversizedSseEvent();
                }
                eventData.push(data);
                eventDataByteLength = nextByteLength;
              }
            }
            if (buffer.length > 0 && (eventData.length > 0 || buffer.startsWith("data:") || "data:".startsWith(buffer))) {
              let pendingData: string;
              if (buffer.startsWith("data:")) {
                pendingData = buffer.slice(5);
                if (pendingData.startsWith(" ")) pendingData = pendingData.slice(1);
                pendingData = pendingData.replace(/\r$/, "");
              } else if ("data:".startsWith(buffer)) {
                pendingData = "";
              } else {
                pendingData = buffer;
              }
              const pendingByteLength =
                eventDataByteLength +
                (eventData.length > 0 && pendingData.length > 0 ? 1 : 0) +
                utf8ByteLength(pendingData);
              const dataLimit = eventType === "error" ? MAX_ERROR_BODY_BYTES : MAX_PENDING_SSE_EVENT_BYTES;
              if (pendingByteLength > dataLimit) {
                if (eventType === "error") {
                  throwSseErrorEvent([...eventData, pendingData].filter((entry) => entry.length > 0).join("\n"));
                }
                throwOversizedSseEvent();
              }
            }
          }
          // SSE events are dispatched on a blank line. If the stream EOFs with a
          // final unterminated event, process that buffered data once for parity
          // with existing final-line handling.
          if (done && eventData.length > 0) {
            const status = yield* processSseEvent();
            if (status === "done") {
              yield* finish();
              return;
            }
          }
          if (finishSeen && usageSeen) {
            yield* finish();
            return;
          }
          if (done) break;
        }
        // Without [DONE], only a finish_reason shows that the response was not cut off.
        if (!finishSeen) {
          const missing = pendingToolCalls.size > 0 ? "its tool calls completed" : "a completion signal";
          throw throwProviderError(`Vendor provider stream ended before ${missing}`, {});
        }
        yield* finish();
      } finally {
        signal?.removeEventListener("abort", cancelReader);
        if (finishTimer !== undefined) clearTimeout(finishTimer);
        // Not awaited: an underlying source that never settles its cancel must not hang the consumer.
        cancelReader();
        try {
          reader.releaseLock();
        } catch {
          // Ignore release lock failures during cleanup.
        }
      }
    },
    healthCheck(): ProviderHealth {
      return {
        status: "healthy",
        checkedAt: new Date().toISOString(),
        message: "vendor adapter is ready",
      };
    },
    async dispose(): Promise<void> {
      // Stateless adapter: dispose is a no-op and is safe to call repeatedly.
    },
  };
  return adapter;
}

/** Creates a `ProviderFactory` for a vendor-shaped OpenAI-compatible provider. */
export function createVendorProviderFactory(options: VendorProviderOptions = {}): ProviderFactory {
  if (options.allowInsecureHttp !== undefined && typeof options.allowInsecureHttp !== "boolean") {
    throw new ValidationError('Vendor provider option "allowInsecureHttp" must be a boolean', {
      details: { option: "allowInsecureHttp" },
    });
  }
  const identity: unknown = options.toolCallIdentity;
  if (identity !== undefined && identity !== "incremental" && identity !== "repeated") {
    throw new ValidationError('Vendor provider option "toolCallIdentity" must be "incremental" or "repeated"', {
      details: { option: "toolCallIdentity", value: identity },
    });
  }
  return {
    providerId: VENDOR_PROVIDER_ID,
    create(): ProviderAdapter {
      return createVendorAdapter(options);
    },
  };
}
