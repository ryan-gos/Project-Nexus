import type {
  ModelMetadata,
  ProviderAdapter,
  ProviderDescriptor,
  ProviderFactory,
  ProviderHealth,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "@nexus/contracts";

/**
 * Reference provider adapter factory (Wave 02-E, ADR-024).
 *
 * This file is production composition-root code shipped by the CLI package and
 * is intentionally self-contained: it imports only from `@nexus/contracts`
 * (never `@nexus/core`) and performs no network or filesystem I/O. Every
 * response is deterministic so the adapter can be used as an end-to-end
 * `ProviderRegistry` + `ProviderRuntime` fixture and as the reference shape for
 * real vendor adapters.
 */

const ECHO_PROVIDER_ID = "echo.echo-provider";
const ECHO_PROVIDER_NAME = "Echo (reference provider)";
const ECHO_PROVIDER_VERSION = "1.0.0";
const ECHO_CONTRACT_VERSION = "1.1.0";

/** Descriptor shared by every adapter created by `createEchoProviderFactory()`. */
export const echoProviderDescriptor: ProviderDescriptor = {
  id: ECHO_PROVIDER_ID,
  name: ECHO_PROVIDER_NAME,
  version: ECHO_PROVIDER_VERSION,
  contractVersion: ECHO_CONTRACT_VERSION,
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "tools", version: "1.0.0", optional: true },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
};

const echoModels: readonly ModelMetadata[] = [
  {
    providerId: ECHO_PROVIDER_ID,
    modelId: "echo-small",
    displayName: "Echo Small",
    contextWindow: 8192,
    maxOutputTokens: 1024,
    toolCalling: false,
    streaming: true,
  },
  {
    providerId: ECHO_PROVIDER_ID,
    modelId: "echo-large",
    displayName: "Echo Large",
    contextWindow: 32768,
    maxOutputTokens: 4096,
    toolCalling: false,
    streaming: true,
  },
];

function copyModel(model: ModelMetadata): ModelMetadata {
  return { ...model };
}

/** Extracts plain text from a provider message (string content or text parts). */
function messageText(message: ProviderMessage | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  let text = "";
  for (const part of message.content) {
    if (part.type === "text") text += part.text;
  }
  return text;
}

/** Last user message text; empty string when the request has no user message. */
function lastUserText(request: ProviderRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message !== undefined && message.role === "user") return messageText(message);
  }
  return "";
}

/**
 * Builds the deterministic echo response. Usage is a deterministic stand-in
 * based on character counts (input = last user text length, output = echoed
 * length), not a real tokenizer count.
 */
function buildResponse(request: ProviderRequest): ProviderResponse {
  const content = lastUserText(request);
  const inputTokens = content.length;
  return {
    content,
    finishReason: "stop",
    usage: {
      inputTokens,
      outputTokens: content.length,
      totalTokens: inputTokens + content.length,
    },
    model: { ...request.model },
  };
}

/**
 * Splits content into chunks that preserve every character so streamed deltas join back to the
 * exact content, including leading and trailing whitespace.
 */
function wordChunks(content: string): string[] {
  return content.match(/\s+|\S+/g) ?? [];
}

function createEchoAdapter(): ProviderAdapter {
  const adapter: ProviderAdapter = {
    descriptor: echoProviderDescriptor,
    async invoke(request: ProviderRequest): Promise<ProviderResponse> {
      return buildResponse(request);
    },
    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const response = buildResponse(request);
      yield { type: "start", model: { ...request.model } };
      for (const chunk of wordChunks(response.content)) {
        yield { type: "delta", text: chunk };
      }
      yield { type: "done", response };
    },
    async listModels(): Promise<readonly ModelMetadata[]> {
      return echoModels.map(copyModel);
    },
    healthCheck(): ProviderHealth {
      return { status: "healthy", checkedAt: new Date().toISOString(), message: "echo adapter is ready" };
    },
    dispose(): void {
      // Stateless adapter: dispose is a no-op and is safe to call repeatedly.
    },
  };
  return adapter;
}

/** Creates a `ProviderFactory` for the deterministic reference echo provider. */
export function createEchoProviderFactory(): ProviderFactory {
  return {
    providerId: ECHO_PROVIDER_ID,
    create(): ProviderAdapter {
      return createEchoAdapter();
    },
  };
}
