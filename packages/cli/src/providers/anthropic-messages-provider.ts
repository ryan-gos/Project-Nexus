import {
  ProviderError,
  ValidationError,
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
  type ProviderFinishReason,
  type ToolCall,
} from "@nexus/contracts";

const PROVIDER_ID = "anthropic.messages";
const PROVIDER_VERSION = "0.1.0";
const CONTRACT_VERSION = "1.1.0";
const DEFAULT_BASE_URL = "https://api.anthropic.com/v1";
const DEFAULT_API_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_SSE_EVENT_BYTES = 64 * 1024;

export interface AnthropicMessagesOptions {
  baseUrl?: string;
  apiKey?: string;
  apiVersion?: string;
  maxTokens?: number;
  fetch?: typeof fetch;
}

export const anthropicMessagesDescriptor: ProviderDescriptor = {
  id: PROVIDER_ID,
  name: "Anthropic Messages API (prototype)",
  version: PROVIDER_VERSION,
  contractVersion: CONTRACT_VERSION,
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "tools", version: "1.0.0", optional: true },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function providerError(message: string, category = "provider-failed", cause?: unknown, status?: number): ProviderError {
  return new ProviderError(message, {
    cause,
    retryable: false,
    details: { category, providerId: PROVIDER_ID, ...(status === undefined ? {} : { status }) },
  });
}

function redact(value: string, apiKey?: string): string {
  let safe = value;
  if (apiKey) {
    safe = safe.split(apiKey).join("[redacted]");
    // Error bodies are retained as raw JSON text. A provider or proxy may
    // encode individual API-key characters as JSON unicode escapes, so also
    // redact that equivalent representation before exposing the detail.
    const escapedKey = apiKey
      .split("")
      .map((character) => {
        const literal = character.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\function redact(value: string, apiKey?: string): string {
  const safe = apiKey ? value.split(apiKey).join("[redacted]") : value;
  const encoder = new TextEncoder();
  let result = "";
  let bytes = 0;
  for (const character of safe) {
    const size = encoder.encode(character).byteLength;
    if (bytes + size > MAX_ERROR_BYTES) break;
    result += character;
    bytes += size;
  }
  return result;
}");
        const unicode = `\\\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
        return `(?:${literal}|${unicode})`;
      })
      .join("");
    safe = safe.replace(new RegExp(escapedKey, "g"), "[redacted]");
  }
  const encoder = new TextEncoder();
  let result = "";
  let bytes = 0;
  for (const character of safe) {
    const size = encoder.encode(character).byteLength;
    if (bytes + size > MAX_ERROR_BYTES) break;
    result += character;
    bytes += size;
  }
  return result;
}

async function readBoundedErrorBody(response: Response, apiKey?: string): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    while (bytes < MAX_ERROR_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      const remaining = MAX_ERROR_BYTES - bytes;
      const chunk = next.value.subarray(0, remaining);
      body += decoder.decode(chunk, { stream: true });
      bytes += chunk.byteLength;
      if (next.value.byteLength > remaining || bytes === MAX_ERROR_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    // Keep the bounded error detail already received; HTTP status remains authoritative.
  } finally {
    body += decoder.decode();
    try { reader.releaseLock(); } catch { /* best-effort cleanup */ }
  }
  return redact(body, apiKey);
}

function resolveBaseUrl(options: AnthropicMessagesOptions): string {
  let url: URL;
  try {
    url = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  } catch (cause) {
    throw new ValidationError('Anthropic option "baseUrl" must be an absolute URL', { cause });
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new ValidationError('Anthropic option "baseUrl" must be a credential-free HTTPS URL without query or fragment');
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function messageText(message: ProviderMessage): string {
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  for (const part of message.content) {
    if (part.type !== "text") {
      throw providerError(`Anthropic prototype does not support ${part.type} content parts yet`, "invalid-request");
    }
    parts.push(part.text);
  }
  return parts.join("");
}

function mapMessages(request: ProviderRequest): { system?: string; messages: JsonRecord[] } {
  const system: string[] = [];
  const messages: JsonRecord[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      system.push(messageText(message));
    } else if (message.role === "tool") {
      // provider@1.1.0 has no assistant-message tool-call history field, so
      // a tool_result cannot be paired losslessly with its preceding tool_use.
      throw providerError(
        "Anthropic prototype cannot represent prior assistant tool_use history with provider@1.1.0",
        "invalid-request",
      );
    } else {
      messages.push({ role: message.role, content: messageText(message) });
    }
  }
  return { ...(system.length > 0 ? { system: system.join("\n\n") } : {}), messages };
}

function mapTools(request: ProviderRequest): JsonRecord[] | undefined {
  if (request.tools === undefined || request.tools.length === 0) return undefined;
  return request.tools.map((tool) => ({
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    input_schema: tool.parameters ?? { type: "object", properties: {} },
  }));
}

function requestBody(request: ProviderRequest, options: AnthropicMessagesOptions, stream: boolean): JsonRecord {
  const mapped = mapMessages(request);
  if (mapped.messages.length === 0) {
    throw providerError("Anthropic Messages requires at least one non-system message", "invalid-request");
  }
  const body: JsonRecord = {
    model: request.model.modelId,
    max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: mapped.messages,
    stream,
  };
  if (mapped.system !== undefined) body.system = mapped.system;
  const tools = mapTools(request);
  if (tools !== undefined) body.tools = tools;
  const params = request.params ?? {};
  if (typeof params.temperature === "number") body.temperature = params.temperature;
  if (typeof params.top_p === "number") body.top_p = params.top_p;
  if (typeof params.top_k === "number") body.top_k = params.top_k;
  if (Array.isArray(params.stop_sequences) && params.stop_sequences.every((entry) => typeof entry === "string")) {
    body.stop_sequences = params.stop_sequences;
  }
  return body;
}

function mapStopReason(value: unknown): ProviderFinishReason {
  if (value === "end_turn" || value === "stop_sequence") return "stop";
  if (value === "max_tokens") return "length";
  if (value === "tool_use") return "tool-calls";
  if (value === "refusal") return "content_filter";
  return "unknown";
}

interface AnthropicUsageParts {
  input?: number;
  cacheCreate?: number;
  cacheRead?: number;
  output?: number;
}

function mergeUsageParts(current: AnthropicUsageParts, value: unknown): AnthropicUsageParts {
  if (!isRecord(value)) return current;
  const next = { ...current };
  const input = nonNegative(value.input_tokens);
  const cacheCreate = nonNegative(value.cache_creation_input_tokens);
  const cacheRead = nonNegative(value.cache_read_input_tokens);
  const output = nonNegative(value.output_tokens);
  if (input !== undefined) next.input = input;
  if (cacheCreate !== undefined) next.cacheCreate = cacheCreate;
  if (cacheRead !== undefined) next.cacheRead = cacheRead;
  if (output !== undefined) next.output = output;
  return next;
}

function toProviderUsage(parts: AnthropicUsageParts): ProviderTokenUsage | undefined {
  const hasInput = parts.input !== undefined || parts.cacheCreate !== undefined || parts.cacheRead !== undefined;
  if (!hasInput && parts.output === undefined) return undefined;
  const inputTokens = (parts.input ?? 0) + (parts.cacheCreate ?? 0) + (parts.cacheRead ?? 0);
  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(parts.output === undefined ? {} : { outputTokens: parts.output }),
    ...(!hasInput || parts.output === undefined ? {} : { totalTokens: inputTokens + parts.output }),
  };
}

function mapToolUse(block: JsonRecord): ToolCall {
  const id = block.id;
  const name = block.name;
  const input = block.input;
  if (!isNonEmptyString(id) || !isNonEmptyString(name) || !isRecord(input)) {
    throw providerError("Anthropic returned an invalid tool_use block");
  }
  return { id, name, arguments: input };
}

function mapResponse(payload: unknown, requestedModel: string): ProviderResponse {
  if (!isRecord(payload) || !Array.isArray(payload.content)) {
    throw providerError("Anthropic returned an invalid Messages response");
  }
  let content = "";
  const toolCalls: ToolCall[] = [];
  for (const entry of payload.content) {
    if (!isRecord(entry)) throw providerError("Anthropic returned an invalid content block");
    if (entry.type === "text" && typeof entry.text === "string") content += entry.text;
    else if (entry.type === "tool_use") toolCalls.push(mapToolUse(entry));
    else throw providerError(`Anthropic response content block "${String(entry.type)}" is not representable by provider@1.1.0`);
  }
  const finishReason = mapStopReason(payload.stop_reason);
  if (toolCalls.length > 0 && finishReason !== "tool-calls") {
    throw providerError("Anthropic returned tool_use blocks without stop_reason tool_use");
  }
  const usage = toProviderUsage(mergeUsageParts({}, payload.usage));
  return {
    content,
    finishReason,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(usage === undefined ? {} : { usage }),
    model: { providerId: PROVIDER_ID, modelId: isNonEmptyString(payload.model) ? payload.model : requestedModel },
  };
}

async function fetchResponse(
  options: AnthropicMessagesOptions,
  body: JsonRecord,
  signal?: AbortSignal,
): Promise<Response> {
  const fetchFn = options.fetch ?? fetch;
  const base = resolveBaseUrl(options);
  let response: Response;
  try {
    response = await fetchFn(`${base}/messages`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "content-type": "application/json",
        "anthropic-version": options.apiVersion ?? DEFAULT_API_VERSION,
        ...(options.apiKey ? { "x-api-key": options.apiKey } : {}),
        ...(body.stream === true ? { accept: "text/event-stream" } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    if (signal?.aborted) throw providerError("Anthropic Messages request was cancelled", "cancelled", cause);
    throw providerError("Anthropic Messages request failed", "provider-failed", cause);
  }
  if (!response.ok) {
    const detail = (await readBoundedErrorBody(response, options.apiKey)) || response.statusText;
    throw providerError(`Anthropic Messages request failed with HTTP ${response.status}: ${detail}`, "provider-failed", undefined, response.status);
  }
  return response;
}

function parseEventData(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch (cause) {
    throw providerError("Anthropic Messages stream sent invalid JSON", "provider-failed", cause);
  }
}

interface TextBlock {
  kind: "text";
  stopped: boolean;
}
interface ToolBlock {
  kind: "tool";
  id: string;
  name: string;
  initialInput: JsonRecord;
  partialJson: string;
  stopped: boolean;
}
type ContentBlock = TextBlock | ToolBlock;

function parseToolInput(block: ToolBlock): JsonRecord {
  if (block.partialJson.length === 0) return block.initialInput;
  if (Object.keys(block.initialInput).length > 0) {
    throw providerError("Anthropic tool_use mixed initial input with input_json_delta fragments");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(block.partialJson) as unknown;
  } catch (cause) {
    throw providerError("Anthropic tool input contained invalid JSON", "provider-failed", cause);
  }
  if (!isRecord(parsed)) throw providerError("Anthropic tool input must be a JSON object");
  return parsed;
}

function createAnthropicAdapter(options: AnthropicMessagesOptions): ProviderAdapter {
  return {
    descriptor: anthropicMessagesDescriptor,
    async invoke(request: ProviderRequest, callOptions?: ProviderInvokeOptions): Promise<ProviderResponse> {
      const response = await fetchResponse(options, requestBody(request, options, false), callOptions?.signal);
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (cause) {
        throw providerError("Anthropic Messages returned invalid JSON", "provider-failed", cause);
      }
      return mapResponse(payload, request.model.modelId);
    },
    async *stream(request: ProviderRequest, callOptions?: ProviderInvokeOptions): AsyncIterable<ProviderStreamEvent> {
      const response = await fetchResponse(options, requestBody(request, options, true), callOptions?.signal);
      if (response.body === null) throw providerError("Anthropic Messages stream response has no body");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const blocks = new Map<number, ContentBlock>();
      const toolCalls: ToolCall[] = [];
      let buffer = "";
      let eventName = "";
      let dataLines: string[] = [];
      let eventBytes = 0;
      let started = false;
      let messageDeltaSeen = false;
      let messageStopped = false;
      let finishReason: ProviderFinishReason = "unknown";
      let usageParts: AnthropicUsageParts = {};
      let responseModel = request.model.modelId;
      let content = "";
      const abort = (): void => { void reader.cancel(callOptions?.signal?.reason).catch(() => undefined); };
      callOptions?.signal?.addEventListener("abort", abort, { once: true });

      function* dispatch(): Generator<ProviderStreamEvent> {
        if (dataLines.length === 0 && eventName === "") return;
        const name = eventName;
        const data = dataLines.join("\n");
        eventName = "";
        dataLines = [];
        eventBytes = 0;
        if (name === "ping") return;
        if (name === "error") {
          const payload = data.length > 0 ? parseEventData(data) : {};
          const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
          const message = isRecord(error) && isNonEmptyString(error.message) ? redact(error.message, options.apiKey) : "Anthropic stream error event";
          throw providerError(message);
        }
        const known = new Set(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
        if (!known.has(name)) return; // Anthropic may add event types; unknown events are ignored.
        const payload = parseEventData(data);
        if (!isRecord(payload) || payload.type !== name) {
          throw providerError(`Anthropic SSE event "${name}" does not match its JSON type`);
        }
        if (name === "message_start") {
          if (started || !isRecord(payload.message)) throw providerError("Anthropic stream has an invalid message_start");
          started = true;
          usageParts = mergeUsageParts(usageParts, payload.message.usage);
          const actualModel = isNonEmptyString(payload.message.model) ? payload.message.model : request.model.modelId;
          responseModel = actualModel;
          yield { type: "start", model: { providerId: PROVIDER_ID, modelId: actualModel } };
          return;
        }
        if (!started) throw providerError(`Anthropic event "${name}" arrived before message_start`);
        if (name === "content_block_start") {
          const index = payload.index;
          const block = payload.content_block;
          if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || !isRecord(block) || blocks.has(index)) {
            throw providerError("Anthropic content_block_start has an invalid index or block");
          }
          if (block.type === "text") {
            if (typeof block.text !== "string") throw providerError("Anthropic text block is malformed");
            blocks.set(index, { kind: "text", stopped: false });
            if (block.text.length > 0) {
              content += block.text;
              yield { type: "delta", text: block.text };
            }
          } else if (block.type === "tool_use") {
            if (!isNonEmptyString(block.id) || !isNonEmptyString(block.name)) throw providerError("Anthropic tool_use block is missing id or name");
            const initialInput = isRecord(block.input) ? block.input : {};
            blocks.set(index, {
              kind: "tool",
              id: block.id,
              name: block.name,
              initialInput,
              partialJson: "",
              stopped: false,
            });
          } else {
            throw providerError(`Anthropic content block "${String(block.type)}" is not representable by provider@1.1.0`);
          }
          return;
        }
        if (name === "content_block_delta") {
          const block = blocks.get(payload.index as number);
          if (block === undefined || !isRecord(payload.delta)) throw providerError("Anthropic content_block_delta references an unknown block");
          if (block.stopped) throw providerError("Anthropic content_block_delta arrived after content_block_stop");
          if (block.kind === "text" && payload.delta.type === "text_delta" && typeof payload.delta.text === "string") {
            content += payload.delta.text;
            if (payload.delta.text.length > 0) yield { type: "delta", text: payload.delta.text };
          } else if (block.kind === "tool" && payload.delta.type === "input_json_delta" && typeof payload.delta.partial_json === "string") {
            block.partialJson += payload.delta.partial_json;
          } else {
            throw providerError(`Anthropic delta "${String(payload.delta.type)}" cannot be represented by provider@1.1.0`);
          }
          return;
        }
        if (name === "content_block_stop") {
          const index = payload.index;
          const block = typeof index === "number" ? blocks.get(index) : undefined;
          if (block === undefined) throw providerError("Anthropic content_block_stop references an unknown block");
          if (block.stopped) throw providerError("Anthropic content block stopped more than once");
          if (payload.incomplete === true) throw providerError("Anthropic resumable incomplete content blocks are not supported by this prototype");
          block.stopped = true;
          if (block.kind === "tool") {
            toolCalls.push({ id: block.id, name: block.name, arguments: parseToolInput(block) });
          }
          return;
        }
        if (name === "message_delta") {
          if (!isRecord(payload.delta)) throw providerError("Anthropic message_delta is malformed");
          messageDeltaSeen = true;
          finishReason = mapStopReason(payload.delta.stop_reason);
          // Anthropic usage values are cumulative. Update only fields actually
          // present, retaining cache counters omitted from later message_delta events.
          usageParts = mergeUsageParts(usageParts, payload.usage);
          return;
        }
        if (name === "message_stop") {
          if (messageStopped || !messageDeltaSeen) throw providerError("Anthropic message_stop arrived without a final message_delta");
          for (const block of blocks.values()) {
            if (!block.stopped) throw providerError("Anthropic message_stop arrived before a content_block_stop");
          }
          if (toolCalls.length > 0 && finishReason !== "tool-calls") {
            throw providerError("Anthropic emitted tool_use blocks without stop_reason tool_use");
          }
          messageStopped = true;
          for (const toolCall of toolCalls) yield { type: "tool-call", toolCall };
          yield {
            type: "done",
            response: {
              content,
              finishReason,
              ...(toolCalls.length > 0 ? { toolCalls } : {}),
              ...(toProviderUsage(usageParts) === undefined ? {} : { usage: toProviderUsage(usageParts) }),
              model: { providerId: PROVIDER_ID, modelId: responseModel },
            },
          };
        }
      }

      const processLine = function* (line: string): Generator<ProviderStreamEvent> {
        if (line === "") {
          yield* dispatch();
          return;
        }
        if (line.startsWith(":")) return;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
          return;
        }
        if (line.startsWith("data:")) {
          const value = line.slice(5).replace(/^ /, "");
          eventBytes += new TextEncoder().encode(value).byteLength;
          if (eventBytes > MAX_SSE_EVENT_BYTES) throw providerError("Anthropic SSE event exceeded the size limit");
          dataLines.push(value);
        }
      };

      try {
        while (!messageStopped) {
          if (callOptions?.signal?.aborted) throw providerError("Anthropic Messages stream was cancelled", "cancelled");
          let next;
          try {
            next = await reader.read();
          } catch (cause) {
            if (callOptions?.signal?.aborted) throw providerError("Anthropic Messages stream was cancelled", "cancelled", cause);
            throw providerError("Anthropic Messages stream read failed", "provider-failed", cause);
          }
          if (callOptions?.signal?.aborted) throw providerError("Anthropic Messages stream was cancelled", "cancelled");
          buffer += decoder.decode(next.value ?? new Uint8Array(), { stream: !next.done });
          let newline: number;
          while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/, "");
            buffer = buffer.slice(newline + 1);
            yield* processLine(line);
            if (messageStopped) break;
          }
          if (next.done) break;
        }
        if (!messageStopped) {
          if (buffer.length > 0) yield* processLine(buffer);
          if (!messageStopped && (dataLines.length > 0 || eventName !== "")) yield* dispatch();
        }
        if (!messageStopped) throw providerError("Anthropic Messages stream ended before message_stop");
      } finally {
        callOptions?.signal?.removeEventListener("abort", abort);
        try { await reader.cancel(); } catch { /* best-effort stream cleanup */ }
        try { reader.releaseLock(); } catch { /* already released */ }
      }
    },
    healthCheck(): ProviderHealth {
      return { status: "healthy", checkedAt: new Date().toISOString(), message: "Anthropic Messages prototype is ready" };
    },
    async dispose(): Promise<void> {
      // Stateless adapter.
    },
  };
}

/** Creates an isolated prototype factory; it is not registered by default. */
export function createAnthropicMessagesProviderFactory(options: AnthropicMessagesOptions = {}): ProviderFactory {
  if (options.maxTokens !== undefined && (!Number.isInteger(options.maxTokens) || options.maxTokens <= 0)) {
    throw new ValidationError('Anthropic option "maxTokens" must be a positive integer');
  }
  if (options.apiVersion !== undefined && !isNonEmptyString(options.apiVersion)) {
    throw new ValidationError('Anthropic option "apiVersion" must be a non-empty string');
  }
  resolveBaseUrl(options);
  return {
    providerId: PROVIDER_ID,
    create(): ProviderAdapter {
      return createAnthropicAdapter(options);
    },
  };
}
