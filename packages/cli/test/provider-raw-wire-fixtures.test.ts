import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderError } from "@nexus/contracts";
import type {
  Logger,
  ProviderAdapter,
  ProviderContext,
  ProviderInvokeOptions,
  ProviderMessage,
  ProviderRequest,
  ProviderStreamEvent,
} from "@nexus/contracts";
import { ConfigService, EventBus } from "@nexus/core";
import { createLogger } from "@nexus/infrastructure";
import { createVendorProviderFactory } from "../dist/providers/vendor-provider.js";

const SCHEMA_REVISION = "openai-chat-completions@2027-01-01";
const PROVENANCE_URL =
  "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create";
const OBSERVED_AT = "2027-01-01T00:00:00.000Z";

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

interface RawWireFixture {
  protocol: "openai-chat-completions";
  schemaRevision: string;
  provenance: {
    kind: "synthetic";
    source: string;
    url: string;
    observedAt: string;
    note: string;
  };
  request: {
    method: "POST";
    path: string;
    headers: Readonly<Record<string, string>>;
    body: Readonly<Record<string, unknown>> & {
      model?: string;
      stream?: boolean;
      messages?: readonly ProviderMessage[];
    };
  };
  response: {
    status: number;
    statusText: string;
    headers: Readonly<Record<string, string>>;
    chunks: readonly string[];
  };
}

interface FixtureResponseOptions {
  onCancel?: () => void;
  oneChunkPerRead?: boolean;
}

function createFixtureResponse(raw: RawWireFixture, options: FixtureResponseOptions = {}): Response {
  const encoder = new TextEncoder();
  const chunks = raw.response.chunks.map((chunk) => encoder.encode(chunk));
  let nextIndex = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.oneChunkPerRead !== true) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      }
    },
    pull(controller) {
      if (options.oneChunkPerRead !== true) return;
      const chunk = chunks[nextIndex];
      nextIndex += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      options.onCancel?.();
    },
  });
  return new Response(stream, {
    status: raw.response.status,
    statusText: raw.response.statusText,
    headers: raw.response.headers,
  });
}

const PROVIDER_ID = "vendor.openai-compatible";
const REQUEST: ProviderRequest = {
  model: { providerId: PROVIDER_ID, modelId: "fixture-model" },
  messages: [{ role: "user", content: "wire fixture test" }],
};

function makeContext(): ProviderContext {
  const logger: Logger = createLogger({ level: "fatal", sinks: [() => undefined] });
  return {
    providerId: PROVIDER_ID,
    logger,
    config: new ConfigService({ env: {} }),
    events: new EventBus(),
  };
}

function fixture(chunks: readonly string[]): RawWireFixture {
  return {
    protocol: "openai-chat-completions",
    schemaRevision: SCHEMA_REVISION,
    provenance: {
      kind: "synthetic",
      source: "OpenAI Chat Completions streaming protocol documentation",
      url: PROVENANCE_URL,
      observedAt: OBSERVED_AT,
      note: "Synthetic deterministic test data; not captured from a live provider.",
    },
    request: {
      method: "POST",
      path: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      body: {
        model: "fixture-model",
        stream: true,
        messages: [{ role: "user", content: "wire fixture test" }],
      },
    },
    response: {
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/event-stream" },
      chunks,
    },
  };
}

function headerRecord(headers: unknown): Record<string, string> {
  const record: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key.toLowerCase()] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry)) record[String(entry[0]).toLowerCase()] = String(entry[1]);
    }
    return record;
  }
  if (headers !== null && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) record[key.toLowerCase()] = String(value);
  }
  return record;
}

function assertCapturedRequest(calls: readonly CapturedCall[], raw: RawWireFixture): void {
  assert.equal(calls.length, 1, "expected exactly one upstream request");
  const call = calls[0];
  assert.ok(call !== undefined, "expected a captured request");
  assert.equal(call.init?.method, "POST", "expected POST");
  assert.equal(new URL(call.url).pathname, raw.request.path, "expected the fixture path");

  const captured = headerRecord(call.init?.headers ?? {});
  const fixtureHeaders = headerRecord(raw.request.headers);
  for (const [name, value] of Object.entries(fixtureHeaders)) {
    assert.equal(captured[name], value, `captured header ${name}`);
  }
  assert.equal(captured["accept"], "text/event-stream", "adapter accept header");

  const body = JSON.parse(String(call.init?.body)) as {
    model?: string;
    stream?: boolean;
    messages?: readonly ProviderMessage[];
  };
  assert.equal(body.model, raw.request.body.model);
  assert.equal(body.stream, raw.request.body.stream);
  assert.deepEqual(body.messages, raw.request.body.messages);
}

async function collectEvents(
  adapter: ProviderAdapter,
  request: ProviderRequest,
  callOptions?: ProviderInvokeOptions,
  events: ProviderStreamEvent[] = [],
): Promise<ProviderStreamEvent[]> {
  for await (const event of adapter.stream!(request, callOptions)) events.push(event);
  return events;
}

function assertProviderError(caught: unknown, pattern: RegExp, category: string): ProviderError {
  assert.ok(caught instanceof ProviderError, `expected ProviderError, got ${String(caught)}`);
  assert.match(caught.message, pattern);
  assert.equal(caught.details?.category, category);
  return caught;
}

describe("provider raw-wire fixture harness", () => {
  it("replays chunked Chat Completions SSE through the real adapter", async () => {
    const raw = fixture([
      'data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{"content":"Hello "},"finish_reason":null}]}\n',
      "\n",
      'data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{"content":"wire"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = await collectEvents(adapter, REQUEST);

    assertCapturedRequest(calls, raw);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://fixture.invalid/v1/chat/completions");
    assert.equal(calls[0]?.init?.method, "POST");
    const requestBody = JSON.parse(String(calls[0]?.init?.body));
    assert.equal(requestBody.model, "fixture-model");
    assert.equal(requestBody.stream, true);
    assert.equal(requestBody.messages[0].content, "wire fixture test");
    assert.deepEqual(calls[0]?.init?.headers, { "Content-Type": "application/json", Accept: "text/event-stream" });
    assert.deepEqual(events.map((event) => event.type), ["start", "delta", "delta", "done"]);
    assert.deepEqual(
      events.filter((event) => event.type === "delta").map((event) => event.text),
      ["Hello ", "wire"],
    );
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "Hello wire");
      assert.equal(terminal.response.finishReason, "stop");
      assert.equal(terminal.response.usage, undefined);
      assert.equal(terminal.response.toolCalls, undefined);
    }
  });

  it("preserves SSE parsing across transport chunk splits and maps a usage-only final chunk", async () => {
    const firstFrame = 'data: {"id":"chatcmpl-split","choices":[{"index":0,"delta":{"content":"split "},"finish_reason":null}]}\n\n';
    const raw = fixture([
      firstFrame.slice(0, 17),
      firstFrame.slice(17, 63),
      firstFrame.slice(63),
      'data: {"id":"chatcmpl-split","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"chatcmpl-split","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = await collectEvents(adapter, REQUEST);

    assertCapturedRequest(calls, raw);
    assert.deepEqual(events.map((event) => event.type), ["start", "delta", "done"]);
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "split ");
      assert.equal(terminal.response.finishReason, "stop");
      assert.deepEqual(terminal.response.usage, { inputTokens: 11, outputTokens: 4, totalTokens: 15 });
      assert.equal(terminal.response.toolCalls, undefined);
    }
  });

  it("accumulates interleaved tool-call fragments by index before emitting complete calls", async () => {
    const raw = fixture([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_","function":{"name":"weather","arguments":"{\\"city\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_0","function":{"name":"lookup","arguments":"{\\"id\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"1","function":{"name":"_tool","arguments":"\\"Tokyo\\"}"}},{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = await collectEvents(adapter, REQUEST);

    assertCapturedRequest(calls, raw);
    assert.deepEqual(events.map((event) => event.type), ["start", "tool-call", "tool-call", "done"]);
    const toolCalls = events.filter((event) => event.type === "tool-call");
    assert.equal(toolCalls.length, 2);
    if (toolCalls[0]?.type === "tool-call" && toolCalls[1]?.type === "tool-call") {
      assert.deepEqual(toolCalls[0].toolCall, { id: "call_0", name: "lookup", arguments: { id: 1 } });
      assert.deepEqual(toolCalls[1].toolCall, { id: "call_1", name: "weather_tool", arguments: { city: "Tokyo" } });
    }
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "");
      assert.equal(terminal.response.finishReason, "tool-calls");
      assert.deepEqual(terminal.response.usage, undefined);
      assert.deepEqual(terminal.response.toolCalls, [
        { id: "call_0", name: "lookup", arguments: { id: 1 } },
        { id: "call_1", name: "weather_tool", arguments: { city: "Tokyo" } },
      ]);
    }
  });

  it("accepts a finish reason followed by EOF without inventing usage", async () => {
    const raw = fixture([
      'data: {"choices":[{"index":0,"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n',
    ]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events = await collectEvents(adapter, REQUEST);

    assertCapturedRequest(calls, raw);
    assert.deepEqual(events.map((event) => event.type), ["start", "delta", "done"]);
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "done");
    if (terminal?.type === "done") {
      assert.equal(terminal.response.content, "complete");
      assert.equal(terminal.response.finishReason, "stop");
      assert.equal(terminal.response.usage, undefined);
      assert.equal(terminal.response.toolCalls, undefined);
    }
  });

  it("rejects malformed JSON in a raw SSE data frame", async () => {
    const raw = fixture(["data: {not-json}\n\n"]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const events: ProviderStreamEvent[] = [];
    let caught: unknown;
    try {
      await collectEvents(adapter, REQUEST, undefined, events);
    } catch (error) {
      caught = error;
    }

    assertProviderError(caught, /invalid JSON/, "provider-failed");
    assert.equal(events.length, 0);
    assertCapturedRequest(calls, raw);
  });

  it("maps an HTTP 500 JSON error body to a bounded, redacted ProviderError", async () => {
    const secret = "sk-fixture-secret-do-not-leak";
    const errorBody = JSON.stringify({
      error: {
        message: `boom ${secret} ` + "x".repeat(9000),
        type: "server_error",
      },
    });
    const raw: RawWireFixture = {
      ...fixture([errorBody]),
      response: {
        status: 500,
        statusText: "Internal Server Error",
        headers: { "content-type": "application/json" },
        chunks: [errorBody],
      },
    };
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch, apiKey: secret }).create(
      {},
      makeContext(),
    );
    const events: ProviderStreamEvent[] = [];
    let caught: unknown;
    try {
      await collectEvents(adapter, REQUEST, undefined, events);
    } catch (error) {
      caught = error;
    }

    const error = assertProviderError(caught, /HTTP 500/, "provider-failed");
    assert.equal(error.details?.status, 500);
    assert.doesNotMatch(error.message, /sk-fixture-secret-do-not-leak/);
    assert.match(error.message, /\[redacted\]/);
    assert.ok(error.message.length < 9000, "error body is bounded to the adapter's 8 KiB limit");
    assert.equal(events.length, 0);
    assertCapturedRequest(calls, raw);
  });

  it("rejects an in-band SSE error event with the redacted message", async () => {
    const secret = "sk-fixture-secret-do-not-leak";
    const raw = fixture([
      "event: error\n",
      `data: {"message":"stream boom ${secret}","code":"fixture_error"}\n\n`,
    ]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw);
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch, apiKey: secret }).create(
      {},
      makeContext(),
    );
    const events: ProviderStreamEvent[] = [];
    let caught: unknown;
    try {
      await collectEvents(adapter, REQUEST, undefined, events);
    } catch (error) {
      caught = error;
    }

    const error = assertProviderError(caught, /stream reported an error event/, "provider-failed");
    assert.doesNotMatch(error.message, /sk-fixture-secret-do-not-leak/);
    assert.match(error.message, /\[redacted\]/);
    assert.equal(events.length, 0);
    assertCapturedRequest(calls, raw);
  });

  it("aborts mid-stream and reports a cancelled ProviderError with a cancelled reader", async () => {
    let readerCancelled = false;
    const raw = fixture([
      'data: {"id":"chatcmpl-abort","choices":[{"index":0,"delta":{"content":"one"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-abort","choices":[{"index":0,"delta":{"content":"two"},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-abort","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls: CapturedCall[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), init });
      return createFixtureResponse(raw, {
        oneChunkPerRead: true,
        onCancel: () => {
          readerCancelled = true;
        },
      });
    };
    const adapter = await createVendorProviderFactory({ baseUrl: "https://fixture.invalid/v1", fetch }).create({}, makeContext());
    const controller = new AbortController();
    const iterator = adapter.stream!(REQUEST, { signal: controller.signal })[Symbol.asyncIterator]();

    assert.equal((await iterator.next()).value?.type, "start");
    assert.equal((await iterator.next()).value?.type, "delta");
    controller.abort();

    await assert.rejects(iterator.next(), (error: unknown) => {
      assert.ok(error instanceof ProviderError, `expected ProviderError, got ${String(error)}`);
      assert.equal(error.details?.category, "cancelled");
      return true;
    });
    assert.equal(readerCancelled, true);
    assertCapturedRequest(calls, raw);
  });

  it("keeps fixture provenance explicit and does not imply live-provider validation", () => {
    const raw = fixture(["data: [DONE]\n\n"]);
    assert.equal(raw.schemaRevision, SCHEMA_REVISION);
    assert.equal(raw.provenance.kind, "synthetic");
    assert.equal(raw.provenance.url, PROVENANCE_URL);
    assert.equal(raw.provenance.observedAt, OBSERVED_AT);
    assert.ok(!Number.isNaN(Date.parse(raw.provenance.observedAt)));
    assert.match(raw.provenance.note, /not captured from a live provider/);
    assert.equal(raw.request.path, "/v1/chat/completions");
  });
});
