import {
  ProviderError,
  type ModelMetadata,
  type ProviderAdapter,
  type ProviderDescriptor,
  type ProviderFactory,
  type ProviderHealth,
  type ProviderMessage,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderStreamEvent,
} from "@nexus/contracts";

/**
 * Recorded-fixture provider factory (Wave 04, G2).
 *
 * Plays back a caller-supplied fixture of models and responses without any
 * network or filesystem access. Responses are matched in fixture order and
 * returned as deep copies; streaming replays a recorded event array when
 * present, otherwise it synthesises start/delta/done from the response.
 * Imports only `@nexus/contracts`.
 */

const FIXTURE_PROVIDER_ID = "fixture.fixture-provider";
const FIXTURE_PROVIDER_NAME = "Fixture (recorded responses)";
const FIXTURE_PROVIDER_VERSION = "1.0.0";
const FIXTURE_CONTRACT_VERSION = "1.1.0";

const STREAM_EVENT_TYPES: readonly string[] = ["start", "delta", "tool-call", "done", "error"];

/** Descriptor shared by every adapter created by `createFixtureProviderFactory()`. */
export const fixtureProviderDescriptor: ProviderDescriptor = {
  id: FIXTURE_PROVIDER_ID,
  name: FIXTURE_PROVIDER_NAME,
  version: FIXTURE_PROVIDER_VERSION,
  contractVersion: FIXTURE_CONTRACT_VERSION,
  capabilities: [
    { id: "chat.completion", version: "1.0.0" },
    { id: "streaming", version: "1.0.0", optional: true },
  ],
};

/** Match criteria for one recorded response; omitted fields match anything. */
export interface ProviderFixtureMatch {
  /** Exact model id equality when present. */
  modelId?: string;
  /** Case-sensitive substring match against the last user message text when present. */
  contains?: string;
}

/** One recorded response (and optional recorded stream) with its match criteria. */
export interface ProviderFixtureResponse {
  match: ProviderFixtureMatch;
  response: ProviderResponse;
  stream?: ProviderStreamEvent[];
}

/** Complete recorded fixture for the fixture provider. */
export interface ProviderFixture {
  models: ModelMetadata[];
  responses: ProviderFixtureResponse[];
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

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
  const messages = Array.isArray(request.messages) ? request.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === "user") return messageText(message);
  }
  return "";
}

/** Splits content into chunks that preserve every character, including whitespace. */
function wordChunks(content: string): string[] {
  return content.match(/\s+|\S+/g) ?? [];
}

function findFixtureEntry(fixture: ProviderFixture, request: ProviderRequest): ProviderFixtureResponse | undefined {
  const userText = lastUserText(request);
  const modelId = request.model.modelId;
  for (const entry of fixture.responses) {
    const match = entry.match ?? {};
    if (match.modelId !== undefined && match.modelId !== modelId) continue;
    if (match.contains !== undefined && !userText.includes(match.contains)) continue;
    return entry;
  }
  return undefined;
}

function resolveEntry(fixture: ProviderFixture, request: ProviderRequest): ProviderFixtureResponse {
  const modelId = request.model.modelId;
  const listed = fixture.models.some((model) => model.modelId === modelId);
  if (!listed) {
    throw new ProviderError('Fixture provider does not know model "' + modelId + '"', {
      retryable: false,
      details: {
        category: "invalid-request",
        providerId: FIXTURE_PROVIDER_ID,
        modelId,
        available: fixture.models.map((model) => model.modelId),
      },
    });
  }
  const entry = findFixtureEntry(fixture, request);
  if (entry === undefined) {
    throw new ProviderError('No recorded fixture response matched model "' + modelId + '"', {
      retryable: false,
      details: {
        category: "provider-failed",
        providerId: FIXTURE_PROVIDER_ID,
        modelId,
        reason: "no recorded response matched the request",
        messageCount: Array.isArray(request.messages) ? request.messages.length : 0,
      },
    });
  }
  return entry;
}

function invalidStream(modelId: string, reason: string): ProviderError {
  return new ProviderError("Recorded fixture stream is invalid: " + reason, {
    retryable: false,
    details: { category: "provider-failed", providerId: FIXTURE_PROVIDER_ID, modelId, reason },
  });
}

function validateRecordedStream(stream: readonly ProviderStreamEvent[], modelId: string): void {
  if (stream.length === 0) throw invalidStream(modelId, "stream must contain at least one event");
  const first: unknown = stream[0];
  if (typeof first !== "object" || first === null || (first as { type?: unknown }).type !== "start") {
    throw invalidStream(modelId, 'stream must start with a "start" event');
  }
  for (let index = 0; index < stream.length; index += 1) {
    const event: unknown = stream[index];
    if (typeof event !== "object" || event === null) {
      throw invalidStream(modelId, "event " + String(index) + " must be an object");
    }
    const type = (event as { type?: unknown }).type;
    if (typeof type !== "string" || !STREAM_EVENT_TYPES.includes(type)) {
      throw invalidStream(modelId, "event " + String(index) + " has an invalid type");
    }
    if (index < stream.length - 1 && (type === "done" || type === "error")) {
      throw invalidStream(modelId, "event " + String(index) + " is terminal but is not the last event");
    }
  }
  const last: unknown = stream[stream.length - 1];
  const lastType =
    typeof last === "object" && last !== null ? (last as { type?: unknown }).type : undefined;
  if (lastType !== "done" && lastType !== "error") {
    throw invalidStream(modelId, 'stream must end with a "done" or "error" event');
  }
}

function createFixtureAdapter(fixture: ProviderFixture): ProviderAdapter {
  const adapter: ProviderAdapter = {
    descriptor: fixtureProviderDescriptor,
    async invoke(request: ProviderRequest): Promise<ProviderResponse> {
      const entry = resolveEntry(fixture, request);
      return cloneValue(entry.response);
    },
    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const entry = resolveEntry(fixture, request);
      if (entry.stream !== undefined) {
        validateRecordedStream(entry.stream, request.model.modelId);
        for (const event of entry.stream) {
          yield cloneValue(event);
        }
        return;
      }
      const response = cloneValue(entry.response);
      yield { type: "start", model: cloneValue(request.model) };
      for (const chunk of wordChunks(response.content)) {
        yield { type: "delta", text: chunk };
      }
      yield { type: "done", response };
    },
    async listModels(): Promise<readonly ModelMetadata[]> {
      return fixture.models.map((model) => cloneValue(model));
    },
    healthCheck(): ProviderHealth {
      return { status: "healthy", checkedAt: new Date().toISOString(), message: "fixture adapter is ready" };
    },
    dispose(): void {
      // Stateless adapter: dispose is a no-op and is safe to call repeatedly.
    },
  };
  return adapter;
}

/** Creates a `ProviderFactory` that replays the supplied recorded fixture. */
export function createFixtureProviderFactory(fixture: ProviderFixture): ProviderFactory {
  const snapshot: ProviderFixture = {
    models: Array.isArray(fixture?.models) ? fixture.models.map((model) => cloneValue(model)) : [],
    responses: Array.isArray(fixture?.responses)
      ? fixture.responses.map((entry) => cloneValue(entry))
      : [],
  };
  return {
    providerId: FIXTURE_PROVIDER_ID,
    create(): ProviderAdapter {
      return createFixtureAdapter(snapshot);
    },
  };
}
